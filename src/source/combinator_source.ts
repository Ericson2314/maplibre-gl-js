import {ErrorEvent, Evented} from '../util/evented.ts';
import {MapSourceDataEvent, type SourceEventType} from '../ui/events.ts';
import {ensureError, extend} from '../util/util.ts';
import {EXTENT} from '../data/extent.ts';
import {ResourceType} from '../util/request_manager.ts';
import {isAbortError} from '../util/abort_error.ts';
import {MessageType} from '../util/actor_messages.ts';
import {loadTileJson} from './load_tilejson.ts';

import type {Source} from './source.ts';
import type {Map} from '../ui/map.ts';
import type {Dispatcher} from '../util/dispatcher.ts';
import type {Tile} from '../tile/tile.ts';
import type {Actor} from '../util/actor.ts';
import type {CanonicalTileID} from '../tile/tile_id.ts';
import type {PromoteIdSpecification, VectorSourceSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {TileEncoding} from './worker_source.ts';
import type {CombinatorLeafParameters, CombinatorTileParameters, CombinatorTree, DifferenceKey} from './combinator_worker_source.ts';

/**
 * GeoJSON by layer: a source whose tiles have a layer for each member of `data`, holding that
 * member's features, as a vector tile source's tiles have layers. Style layers draw it by
 * `source-layer`.
 */
export type GeoJSONLayersSourceSpecification = {
    type: 'geojson-layers';
    /** The GeoJSON of each layer, keyed by the layer's name. */
    data: Record<string, GeoJSON.GeoJSON>;
    /** The maximum zoom the GeoJSON is tiled at; by default that of the source it is combined with, or 18. */
    maxzoom?: number;
    /** As for a `geojson` source. */
    buffer?: number;
    /** As for a `geojson` source. */
    tolerance?: number;
    promoteId?: PromoteIdSpecification;
    attribution?: string;
};

/**
 * The union of sources: each layer of its tiles holds the features of that layer of all of
 * `sources`' tiles.
 */
export type UnionSourceSpecification = {
    type: 'union';
    sources: CombinableSourceSpecification[];
    promoteId?: PromoteIdSpecification;
    attribution?: string;
};

/**
 * The difference of two sources: each layer of its tiles holds the features of that layer of
 * `source`'s tiles but those whose key is the id of a feature of that layer of `subtract`.
 * `subtract` is GeoJSON, `geojson-layers` or a `union` of them, whose features are all at hand, so
 * a feature is subtracted wherever it is, even by a feature without a geometry. A feature's key is
 * given by `key`, an expression evaluated on it, the same for every layer or by layer; by default,
 * or for a layer it does not name, the feature id.
 */
export type DifferenceSourceSpecification = {
    type: 'difference';
    source: CombinableSourceSpecification;
    subtract: CombinableSourceSpecification;
    key?: DifferenceKey;
    promoteId?: PromoteIdSpecification;
    attribution?: string;
};

/**
 * A source that can be an operand of a source combinator.
 */
export type CombinableSourceSpecification =
    | VectorSourceSpecification
    | GeoJSONLayersSourceSpecification
    | UnionSourceSpecification
    | DifferenceSourceSpecification;

/** The maximum zoom GeoJSON is tiled at when nothing says otherwise, as for a `geojson` source. */
const DEFAULT_GEOJSON_MAXZOOM = 18;

/**
 * The definition of a source combinator, or of GeoJSON by layer.
 */
export type CombinatorSourceSpecification = GeoJSONLayersSourceSpecification | UnionSourceSpecification | DifferenceSourceSpecification;

/**
 * A `vector` operand of a combinator source, with what its TileJSON says once it is loaded.
 */
type VectorLeaf = {
    specification: VectorSourceSpecification;
    tiles?: string[];
    minzoom: number;
    maxzoom: number;
    scheme: string;
    encoding?: TileEncoding;
};

/**
 * A source combinator, or GeoJSON by layer: a source whose tiles are computed from other sources'
 * tiles, layer by layer. The `geojson-layers` source type is GeoJSON by layer
 * ({@link GeoJSONLayersSourceSpecification}); the `union` and `difference` source types combine
 * their operands ({@link UnionSourceSpecification}, {@link DifferenceSourceSpecification}), which
 * are `vector` sources, GeoJSON by layer, or other combinators, given inline.
 *
 * The source's worker gets each operand's tile and combines them before parsing, so a combined
 * tile is drawn, hovered and queried like any vector tile. Its zoom range is that of its `vector`
 * operands, which are each overzoomed beyond their own maxzoom.
 *
 * @example
 * ```ts
 * map.addSource('railways', {
 *     type: 'union',
 *     sources: [
 *         {
 *             type: 'difference',
 *             source: {type: 'vector', url: 'https://example.com/railways.json'},
 *             subtract: {type: 'geojson-layers', data: {tracks: {type: 'FeatureCollection', features: [{type: 'Feature', id: 123, properties: {}, geometry: null}]}}}
 *         },
 *         {type: 'geojson-layers', data: {tracks: {type: 'FeatureCollection', features: [...]}}}
 *     ]
 * });
 * ```
 */
export class CombinatorSource extends Evented<SourceEventType> implements Source {
    type: string;
    id: string;
    minzoom: number;
    maxzoom: number;
    tileSize: number;
    promoteId: PromoteIdSpecification;
    attribution: string;
    isTileClipped: boolean;
    reparseOverscaled: boolean;

    dispatcher: Dispatcher;
    map: Map;
    actorPromise: Promise<Actor>;
    _options: CombinatorSourceSpecification;
    _leaves: VectorLeaf[];
    _tree: CombinatorTree;
    _request: AbortController;
    _loaded: boolean;

    constructor(id: string, options: CombinatorSourceSpecification, dispatcher: Dispatcher, eventedParent: Evented) {
        super();
        this.id = id;
        this.type = options.type;
        this.dispatcher = dispatcher;
        this.minzoom = 0;
        this.maxzoom = (options.type === 'geojson-layers' ? options.maxzoom : undefined) ?? DEFAULT_GEOJSON_MAXZOOM;
        this.tileSize = 512;
        this.isTileClipped = true;
        this.reparseOverscaled = true;
        this.promoteId = options.promoteId;
        this.attribution = options.attribution;
        this._options = extend({}, options);
        this._leaves = [];
        this._tree = this._toTree(options);
        this._loaded = false;
        this.actorPromise = dispatcher.getActor();
        this.setEventedParent(eventedParent);
    }

    /**
     * The definition its worker evaluates, numbering the `vector` operands in {@link _leaves}.
     */
    _toTree(specification: CombinableSourceSpecification): CombinatorTree {
        switch (specification.type) {
            case 'vector':
                this._leaves.push({specification, minzoom: 0, maxzoom: 22, scheme: 'xyz'});
                return {type: 'vector', leaf: this._leaves.length - 1, encoding: specification.encoding};
            case 'geojson-layers':
                return {
                    type: 'geojson-layers',
                    data: specification.data,
                    geojsonVtOptions: {
                        buffer: (specification.buffer ?? 128) * EXTENT / this.tileSize,
                        tolerance: (specification.tolerance ?? 0.375) * EXTENT / this.tileSize,
                        extent: EXTENT,
                        maxZoom: specification.maxzoom,
                    },
                };
            case 'union':
                return {type: 'union', sources: specification.sources.map(source => this._toTree(source))};
            case 'difference':
                return {type: 'difference', source: this._toTree(specification.source), subtract: this._toTree(specification.subtract), key: specification.key};
            default:
                throw new Error(`sources.${this.id}: a source of type "${(specification as {type: string}).type}" cannot be combined`);
        }
    }

    /**
     * Loads the TileJSON of the `vector` operands, which sets the source's zoom range, and gives
     * the source's worker its definition.
     */
    async load(): Promise<void> {
        this._loaded = false;
        this.fire(new MapSourceDataEvent('dataloading'));
        this._request = new AbortController();
        try {
            await Promise.all(this._leaves.map(async leaf => {
                const tileJSON = await loadTileJson(leaf.specification, this.map._requestManager, this._request, this.map._ownerWindow);
                if (tileJSON) extend(leaf, tileJSON);
            }));
            if (this._leaves.length > 0) {
                this.minzoom = Math.min(...this._leaves.map(leaf => leaf.minzoom));
                this.maxzoom = Math.max(...this._leaves.map(leaf => leaf.maxzoom));
            }
            setGeoJSONMaxZoom(this._tree, this.maxzoom);
            await (await this.actorPromise).sendAsync({type: MessageType.setCombinatorTree, data: {type: this.type, source: this.id, tree: this._tree}});
            this._request = null;
            this._loaded = true;
            this.fire(new MapSourceDataEvent('data', {sourceDataType: 'metadata'}));
            this.fire(new MapSourceDataEvent('data', {sourceDataType: 'content'}));
        } catch (err) {
            this._request = null;
            this._loaded = true;
            if (!isAbortError(err)) this.fire(new ErrorEvent(ensureError(err)));
        }
    }

    loaded(): boolean {
        return this._loaded;
    }

    onAdd(map: Map): void {
        this.map = map;
        this.load();
    }

    onRemove(): void {
        this._request?.abort();
        this._request = null;
        this.actorPromise.then(actor => actor.sendAsync({type: MessageType.removeSource, data: {type: this.type, source: this.id}}));
    }

    serialize(): CombinatorSourceSpecification {
        return extend({}, this._options);
    }

    hasTransition(): boolean {
        return false;
    }

    /**
     * What each `vector` operand is to load for a tile: the tile, or the tile at its maxzoom that
     * it is overzoomed from, or nothing below its minzoom.
     */
    async _leafParameters(tile: Tile): Promise<CombinatorLeafParameters[]> {
        const {canonical} = tile.tileID;
        const requestFor = (tileID: CanonicalTileID, leaf: VectorLeaf) => this.map._requestManager.transformRequest(
            tileID.url(leaf.tiles, this.map.getPixelRatio(), leaf.scheme, this.map.style.projection.worldCoordinateHelper.tileMatrixSet),
            ResourceType.Tile
        );
        return Promise.all(this._leaves.map(async (leaf): Promise<CombinatorLeafParameters> => {
            if (!leaf.tiles || canonical.z < leaf.minzoom) return null;
            if (canonical.z <= leaf.maxzoom) return {request: await requestFor(canonical, leaf)};
            const maxZoomTileID = tile.tileID.scaledTo(leaf.maxzoom).canonical;
            const overzoomRequest = await requestFor(maxZoomTileID, leaf);
            return {request: overzoomRequest, overzoomParameters: {maxZoomTileID, overzoomRequest}};
        }));
    }

    async loadTile(tile: Tile): Promise<void> {
        const message = !tile.actor ? MessageType.loadTile : MessageType.reloadTile;
        tile.actor = await this.actorPromise;
        const params: CombinatorTileParameters = {
            type: this.type,
            uid: tile.uid,
            tileID: tile.tileID,
            zoom: tile.tileID.overscaledZ,
            maxZoom: this.maxzoom,
            tileSize: this.tileSize,
            source: this.id,
            pixelRatio: this.map.getPixelRatio(),
            showCollisionBoxes: this.map.showCollisionBoxes,
            promoteId: this.promoteId,
            subdivisionGranularity: this.map.style.projection.subdivisionGranularity,
            leaves: await this._leafParameters(tile),
        };

        tile.abortController = new AbortController();
        try {
            const data = await tile.actor.sendAsync({type: message, data: params}, tile.abortController);
            delete tile.abortController;
            tile.unloadVectorData();
            if (!tile.aborted) {
                tile.loadVectorData(data, this.map.style, message === MessageType.reloadTile);
            }
        } catch (err) {
            delete tile.abortController;
            if (tile.aborted || isAbortError(err)) return;
            throw err;
        }
    }

    async abortTile(tile: Tile): Promise<void> {
        tile.abortController?.abort();
        delete tile.abortController;
        tile.aborted = true;
    }

    async unloadTile(tile: Tile): Promise<void> {
        tile.unloadVectorData();
        await (await this.actorPromise).sendAsync({type: MessageType.removeTile, data: {uid: tile.uid, type: this.type, source: this.id}});
    }
}

/**
 * Tiles the GeoJSON of a definition up to the source's maxzoom where it does not say otherwise.
 */
function setGeoJSONMaxZoom(tree: CombinatorTree, maxzoom: number): void {
    switch (tree.type) {
        case 'geojson-layers':
            tree.geojsonVtOptions.maxZoom ??= maxzoom;
            return;
        case 'union':
            for (const source of tree.sources) setGeoJSONMaxZoom(source, maxzoom);
            return;
        case 'difference':
            setGeoJSONMaxZoom(tree.source, maxzoom);
            setGeoJSONMaxZoom(tree.subtract, maxzoom);
    }
}
