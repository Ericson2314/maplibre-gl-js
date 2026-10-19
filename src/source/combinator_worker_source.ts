import Point from '@mapbox/point-geometry';
import {createExpression, type ExpressionSpecification, type StyleExpression} from '@maplibre/maplibre-gl-style-spec';
import {EXTENT} from '../data/extent.ts';
import {GeoJSONWorkerSource} from './geojson_worker_source.ts';
import {VectorTileWorkerSource} from './vector_tile_worker_source.ts';
import {decodeTile, VectorWorkerSource} from './vector_worker_source.ts';

import type {VectorTileFeatureLike, VectorTileLayerLike, VectorTileLike} from '@maplibre/vt-pbf';
import type {GeoJSONVTOptions} from '@maplibre/geojson-vt';
import type {RequestParameters} from '../util/ajax.ts';
import type {OverzoomParameters, TileEncoding, WorkerTileParameters} from './worker_source.ts';
import type {LoadVectorTileResult} from './vector_worker_source.ts';

/**
 * A combinator source's definition as its worker evaluates it: the source definition, with each
 * `vector` operand numbered, so that the main thread can send each tile's requests for them.
 */
export type CombinatorTree =
    | {type: 'vector'; leaf: number; encoding?: TileEncoding}
    | {type: 'geojson-layers'; data: Record<string, GeoJSON.GeoJSON>; geojsonVtOptions: GeoJSONVTOptions}
    | {type: 'union'; sources: CombinatorTree[]}
    | {type: 'difference'; source: CombinatorTree; subtract: CombinatorTree; key?: DifferenceKey};

/**
 * What a `difference` matches a feature of its `source` by against the ids of the features of its
 * `subtract`: an expression evaluated on the feature, the same for every layer or by layer. A layer
 * without one uses `['id']`, the feature id.
 */
export type DifferenceKey = ExpressionSpecification | Record<string, ExpressionSpecification>;

/**
 * Parameters to give a combinator source's worker its definition.
 */
export type SetCombinatorTreeParameters = {
    type: string;
    source: string;
    tree: CombinatorTree;
};

/**
 * What a tile's `vector` operand is to load: its request, and the parameters to overzoom it from
 * the tile at that operand's maxzoom, numbered as {@link CombinatorTree} numbers the operands; null
 * for an operand without data at the tile's zoom.
 */
export type CombinatorLeafParameters = {
    request: RequestParameters;
    overzoomParameters?: OverzoomParameters;
} | null;

/**
 * Parameters to load a combinator source's tile.
 */
export type CombinatorTileParameters = WorkerTileParameters & {
    leaves: CombinatorLeafParameters[];
};

type FeatureId = number | string;

/**
 * A layer of a combined tile: features from any number of tiles, all at {@link EXTENT}.
 */
class CombinedLayer implements VectorTileLayerLike {
    version = 2;
    extent = EXTENT;
    name: string;
    features: VectorTileFeatureLike[];

    constructor(name: string, features: VectorTileFeatureLike[]) {
        this.name = name;
        this.features = features;
    }

    get length(): number {
        return this.features.length;
    }

    feature(i: number): VectorTileFeatureLike {
        return this.features[i];
    }
}

/**
 * A tile's data decoded. A combinator only reads its operands' data, so it decodes it itself.
 */
function decoded(tileData: LoadVectorTileResult): VectorTileLike {
    return tileData.vectorTile ?? decodeTile(tileData.rawData as ArrayBuffer, tileData.encoding, undefined);
}

/**
 * A layer's features, at {@link EXTENT}, the extent a combined tile is encoded at.
 */
function featuresOf(layer: VectorTileLayerLike): VectorTileFeatureLike[] {
    const features: VectorTileFeatureLike[] = [];
    for (let i = 0; i < layer.length; i++) {
        features.push(atExtent(layer.feature(i)));
    }
    return features;
}

/**
 * A feature with its geometry scaled to {@link EXTENT}, as the layers of an encoded tile have one
 * extent for all their features.
 */
function atExtent(feature: VectorTileFeatureLike): VectorTileFeatureLike {
    if (feature.extent === EXTENT) return feature;
    const scale = EXTENT / feature.extent;
    return {
        type: feature.type,
        id: feature.id,
        properties: feature.properties,
        extent: EXTENT,
        loadGeometry: () => feature.loadGeometry().map(ring => ring.map(point => new Point(Math.round(point.x * scale), Math.round(point.y * scale)))),
    };
}

/**
 * A combined tile's data, from its layers' features, or null if it has none.
 */
function combined(layers: Map<string, VectorTileFeatureLike[]>): LoadVectorTileResult | null {
    const tile: VectorTileLike = {layers: {}};
    for (const [name, features] of layers) {
        if (features.length > 0) tile.layers[name] = new CombinedLayer(name, features);
    }
    return Object.keys(tile.layers).length > 0 ? {vectorTile: tile} : null;
}

/**
 * A tile's data as a combinator passes it on: as it is, but for how fresh it was, which a combined
 * tile has no single answer to.
 */
function passedOn({vectorTile, rawData, encoding}: LoadVectorTileResult): LoadVectorTileResult {
    return {vectorTile, rawData, encoding};
}

/**
 * A `difference`'s key expression, compiled; throws an error saying what is wrong with it otherwise.
 */
function compileKey(expression: ExpressionSpecification, rootKey: string): StyleExpression {
    const compiled = createExpression(expression, rootKey);
    if (compiled.result === 'error') throw new Error(`${rootKey}: ${compiled.value.map(error => error.message).join(', ')}`);
    return compiled.value;
}

/**
 * A node of a combinator source's definition, which gets its tiles' data.
 */
interface CombinatorNode {
    loadVectorTile(params: CombinatorTileParameters, abortController: AbortController): Promise<LoadVectorTileResult | null>;
    /** The ids of all the features, by layer, for a node that has them all at hand. */
    featureIds?(): Map<string, Set<FeatureId>>;
}

/**
 * A `vector` operand, which a {@link VectorTileWorkerSource} fetches.
 */
class VectorNode implements CombinatorNode {
    workerSource: VectorTileWorkerSource;
    leaf: number;
    encoding: TileEncoding;

    constructor(workerSource: VectorTileWorkerSource, leaf: number, encoding: TileEncoding) {
        this.workerSource = workerSource;
        this.leaf = leaf;
        this.encoding = encoding;
    }

    async loadVectorTile(params: CombinatorTileParameters, abortController: AbortController): Promise<LoadVectorTileResult | null> {
        const leafParams = params.leaves[this.leaf];
        if (!leafParams) return null;
        return this.workerSource.loadVectorTile({...params, ...leafParams, encoding: this.encoding, etag: undefined}, abortController);
    }
}

/**
 * A `geojson-layers` operand: GeoJSON by layer, each indexed by a {@link GeoJSONWorkerSource}.
 */
class GeoJSONLayersNode implements CombinatorNode {
    data: Record<string, GeoJSON.GeoJSON>;
    workerSources: Map<string, GeoJSONWorkerSource>;

    constructor(data: Record<string, GeoJSON.GeoJSON>, workerSources: Map<string, GeoJSONWorkerSource>) {
        this.data = data;
        this.workerSources = workerSources;
    }

    async loadVectorTile(params: CombinatorTileParameters): Promise<LoadVectorTileResult | null> {
        const layers = new Map<string, VectorTileFeatureLike[]>();
        for (const [name, workerSource] of this.workerSources) {
            const tileData = await workerSource.loadVectorTile(params);
            if (!tileData) continue;
            layers.set(name, Object.values(decoded(tileData).layers).flatMap(featuresOf));
        }
        return combined(layers);
    }

    featureIds(): Map<string, Set<FeatureId>> {
        const result = new Map<string, Set<FeatureId>>();
        for (const [name, geojson] of Object.entries(this.data)) {
            const features = geojson.type === 'FeatureCollection' ? geojson.features : geojson.type === 'Feature' ? [geojson] : [];
            result.set(name, new Set(features.map(feature => feature.id).filter(id => id !== undefined)));
        }
        return result;
    }
}

/**
 * A `union`: each layer's features from all of its operands. A tile that only one operand has data
 * for is that operand's, as it is.
 */
class UnionNode implements CombinatorNode {
    sources: CombinatorNode[];

    constructor(sources: CombinatorNode[]) {
        this.sources = sources;
    }

    async loadVectorTile(params: CombinatorTileParameters, abortController: AbortController): Promise<LoadVectorTileResult | null> {
        const tiles = (await Promise.all(this.sources.map(source => source.loadVectorTile(params, abortController)))).filter(tile => tile);
        if (tiles.length === 0) return null;
        if (tiles.length === 1) return passedOn(tiles[0]);

        const layers = new Map<string, VectorTileFeatureLike[]>();
        for (const tile of tiles) {
            for (const [name, layer] of Object.entries(decoded(tile).layers)) {
                layers.set(name, [...(layers.get(name) ?? []), ...featuresOf(layer)]);
            }
        }
        return combined(layers);
    }

    featureIds(): Map<string, Set<FeatureId>> | undefined {
        if (!this.sources.every(source => source.featureIds)) return undefined;
        const result = new Map<string, Set<FeatureId>>();
        for (const source of this.sources) {
            for (const [name, ids] of source.featureIds()) {
                result.set(name, new Set([...(result.get(name) ?? []), ...ids]));
            }
        }
        return result;
    }
}

/**
 * A `difference`: the features of its `source` whose key is not the id of a feature of its
 * `subtract` in the same layer. The ids are those of all of `subtract`'s features, not just the
 * tile's, so that a feature is subtracted whether or not the feature that subtracts it reaches
 * the tile, or has a geometry at all. Only the features of the layers with ids to subtract are
 * read, and a tile that none are subtracted from is `source`'s, as it is.
 */
class DifferenceNode implements CombinatorNode {
    source: CombinatorNode;
    subtracted: Map<string, Set<FeatureId>>;
    keyOf: (layer: string) => StyleExpression | undefined;

    constructor(source: CombinatorNode, subtracted: Map<string, Set<FeatureId>>, keyOf: (layer: string) => StyleExpression | undefined) {
        this.source = source;
        this.subtracted = subtracted;
        this.keyOf = keyOf;
    }

    async loadVectorTile(params: CombinatorTileParameters, abortController: AbortController): Promise<LoadVectorTileResult | null> {
        const tileData = await this.source.loadVectorTile(params, abortController);
        if (!tileData) return null;

        const tile = decoded(tileData);
        const remaining = new Map<string, VectorTileFeatureLike[]>();
        for (const [name, layer] of Object.entries(tile.layers)) {
            const ids = this.subtracted.get(name);
            if (!ids?.size) continue;
            const features = featuresOf(layer);
            const kept = this._kept(name, ids, features, params.zoom);
            if (kept.length < features.length) remaining.set(name, kept);
        }
        if (remaining.size === 0) return passedOn(tileData);

        const layers = new Map<string, VectorTileFeatureLike[]>();
        for (const [name, layer] of Object.entries(tile.layers)) {
            layers.set(name, remaining.get(name) ?? featuresOf(layer));
        }
        return combined(layers);
    }

    _kept(layer: string, ids: Set<FeatureId>, features: VectorTileFeatureLike[], zoom: number): VectorTileFeatureLike[] {
        const key = this.keyOf(layer);
        return features.filter(feature => !ids.has(key ? key.evaluate({zoom}, feature) : feature.id));
    }
}

/**
 * The {@link WorkerSource} implementation that supports the source combinators, the `union`,
 * `difference` and `geojson-layers` source types: it evaluates the source's definition, getting
 * its operands' tiles' data with {@link VectorWorkerSource.loadVectorTile}, and loads the combined tile as
 * any {@link VectorWorkerSource} does.
 */
export class CombinatorWorkerSource extends VectorWorkerSource {
    root: Promise<CombinatorNode>;

    /**
     * Sets the source's definition, which tiles are then loaded from.
     */
    async setTree(params: SetCombinatorTreeParameters): Promise<void> {
        this.root = this._createNode(params.tree, params.source, `sources.${params.source}`);
        await this.root;
        this.tileState.clearLoaded();
    }

    /**
     * Implements {@link VectorWorkerSource.loadVectorTile}.
     */
    async loadVectorTile(params: CombinatorTileParameters, abortController: AbortController): Promise<LoadVectorTileResult | null> {
        return (await this.root).loadVectorTile(params, abortController);
    }

    async _createNode(tree: CombinatorTree, source: string, key: string): Promise<CombinatorNode> {
        switch (tree.type) {
            case 'vector':
                return new VectorNode(new VectorTileWorkerSource(this.actor, this.layerIndex, this.availableImages), tree.leaf, tree.encoding);
            case 'geojson-layers':
                return this._createGeoJSONLayersNode(tree, source);
            case 'union':
                return new UnionNode(await Promise.all(tree.sources.map((child, i) => this._createNode(child, source, `${key}.sources[${i}]`))));
            case 'difference':
                return this._createDifferenceNode(tree, source, key);
        }
    }

    async _createGeoJSONLayersNode(tree: Extract<CombinatorTree, {type: 'geojson-layers'}>, source: string): Promise<CombinatorNode> {
        const workerSources = new Map<string, GeoJSONWorkerSource>();
        for (const [name, data] of Object.entries(tree.data)) {
            const workerSource = new GeoJSONWorkerSource(this.actor, this.layerIndex, this.availableImages);
            await workerSource.loadData({type: 'geojson', source, data, geojsonVtOptions: {...tree.geojsonVtOptions}});
            workerSources.set(name, workerSource);
        }
        return new GeoJSONLayersNode(tree.data, workerSources);
    }

    async _createDifferenceNode(tree: Extract<CombinatorTree, {type: 'difference'}>, source: string, key: string): Promise<CombinatorNode> {
        const [minuend, subtrahend] = await Promise.all([
            this._createNode(tree.source, source, `${key}.source`),
            this._createNode(tree.subtract, source, `${key}.subtract`),
        ]);
        const subtracted = subtrahend.featureIds?.();
        if (!subtracted) {
            throw new Error(`${key}.subtract: a difference subtracts the features of GeoJSON, which has the ids of all its features at hand`);
        }
        return new DifferenceNode(minuend, subtracted, this._compileKeys(tree.key, `${key}.key`));
    }

    /**
     * The key of each layer's features, from a `difference`'s `key`: undefined for a layer whose
     * features are matched by their feature id.
     */
    _compileKeys(key: DifferenceKey | undefined, rootKey: string): (layer: string) => StyleExpression | undefined {
        if (key === undefined) return () => undefined;
        if (Array.isArray(key)) {
            const compiled = compileKey(key, rootKey);
            return () => compiled;
        }
        const byLayer = new Map(Object.entries(key).map(([name, expression]) => [name, compileKey(expression, `${rootKey}.${name}`)]));
        return layer => byLayer.get(layer);
    }
}
