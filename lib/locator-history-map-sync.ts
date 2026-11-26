import type { Feature, FeatureCollection } from 'geojson';
import type { PluginAPI } from '@tak-ps/cloudtak';
import { coreMap } from './core.ts';
import { listHistory, listLocators } from '../api/tak-portal-client.ts';
import { useLocatorStore } from '../stores/plugin-state.ts';
import type { HistoryEntry, Locator } from './types.ts';
import {
    locationHistoryGeoJsonFeatures,
    type LocationHistoryPointMeta,
    type LocationHistoryPosition,
} from './location-history.ts';
import {
    importAuthoredGeoJsonFeature,
    normalizeAuthoredGeoJsonFeature,
} from './locator-map-import.ts';

const POLL_INTERVAL_MS = 15_000;
const FEATURE_PREFIX = 'locator-plugin';

/** Our own map source and layers. A runtime bundle cannot add a CloudTAK overlay. */
const SOURCE = 'locator-plugin-history';
const LAYERS = [
    {
        id: `${SOURCE}-line`,
        type: 'line' as const,
        source: SOURCE,
        filter: ['==', ['geometry-type'], 'LineString'] as ['==', ['geometry-type'], 'LineString'],
        paint: {
            'line-color': ['coalesce', ['get', 'stroke'], '#ff00ff'] as ['coalesce', ['get', 'stroke'], string],
            'line-width': ['coalesce', ['get', 'stroke-width'], 2] as ['coalesce', ['get', 'stroke-width'], number],
        },
    },
    {
        // Stays visible if the map has no image for the CoT type
        id: `${SOURCE}-point`,
        type: 'circle' as const,
        source: SOURCE,
        filter: ['==', ['geometry-type'], 'Point'] as ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 4, 'circle-color': '#ff00ff' },
    },
    {
        // CloudTAK loads CoT icons into the map as layers ask for them
        id: `${SOURCE}-icon`,
        type: 'symbol' as const,
        source: SOURCE,
        filter: ['==', ['geometry-type'], 'Point'] as ['==', ['geometry-type'], 'Point'],
        layout: {
            'icon-image': ['get', 'icon'] as ['get', 'icon'],
            'icon-allow-overlap': true,
            'text-field': ['coalesce', ['get', 'callsign'], ''] as ['coalesce', ['get', 'callsign'], string],
            'text-font': ['Open Sans Bold'],
            'text-size': 12,
            'text-offset': [0, 2] as [number, number],
            'text-optional': true,
        },
        paint: { 'text-color': '#ffffff', 'text-halo-color': '#000000', 'text-halo-width': 1 },
    },
];

export function locatorMapFeatureIds(locatorId: string): { pointId: string; trailId: string } {
    return {
        pointId: `${FEATURE_PREFIX}-${locatorId}-point`,
        trailId: `${FEATURE_PREFIX}-${locatorId}-trail`,
    };
}

function historyToTrack(
    entries: HistoryEntry[],
): { positions: LocationHistoryPosition[]; meta: LocationHistoryPointMeta[] } {
    const withCoords = entries
        .filter((e) => e.latitude != null && e.longitude != null)
        .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    const positions: LocationHistoryPosition[] = withCoords.map((e) => [
        e.longitude!,
        e.latitude!,
        0,
    ]);
    const meta: LocationHistoryPointMeta[] = withCoords.map((e) => ({ timestamp: e.at }));

    return { positions, meta };
}

function buildRemarks(locator: Locator, latest: HistoryEntry | undefined): string {
    const parts: string[] = [`SMS locator ${locator.slug}`];
    if (latest?.accuracyMeters != null) {
        parts.push(`±${Math.round(latest.accuracyMeters)}m`);
    }
    if (latest?.remarks?.trim()) {
        parts.push(latest.remarks.trim());
    }
    return parts.join(' · ');
}

type DrawnFeature = {
    id: string;
    feature: Feature;
};

function featuresForLocator(locator: Locator, history: HistoryEntry[]): DrawnFeature[] {
    const { positions, meta } = historyToTrack(history);
    if (positions.length === 0) return [];

    const latest = history.find((e) => e.latitude != null && e.longitude != null);
    const remarks = buildRemarks(locator, latest);
    const features = locationHistoryGeoJsonFeatures(positions, meta, {
        callsign: locator.title,
        remarks,
        startTime: meta[0]?.timestamp,
        endTime: meta[meta.length - 1]?.timestamp,
    });

    const { pointId, trailId } = locatorMapFeatureIds(locator.id);
    return features.map((feat) => {
        const stableId = feat.geometry.type === 'LineString' ? trailId : pointId;
        const feature: Feature = feat.geometry.type === 'LineString'
            ? {
                type: 'Feature',
                id: stableId,
                properties: feat.properties,
                geometry: {
                    type: 'LineString',
                    coordinates: feat.geometry.coordinates as LocationHistoryPosition[],
                },
            }
            : {
                type: 'Feature',
                id: stableId,
                properties: feat.properties,
                geometry: {
                    type: 'Point',
                    coordinates: feat.geometry.coordinates as LocationHistoryPosition,
                },
            };
        return { id: stableId, feature };
    });
}

function asOverlayFeature(norm: Feature): Feature {
    const properties = { ...(norm.properties ?? {}) };
    if (properties.stale instanceof Date) {
        properties.stale = properties.stale.toISOString();
    }
    if (norm.geometry?.type === 'Point' && typeof properties.type === 'string' && properties.icon == null) {
        properties.icon = properties.type;
    }
    return { ...norm, properties };
}

export class LocatorHistoryMapSync {
    private api: PluginAPI;
    private timer: ReturnType<typeof setInterval> | null = null;
    private closed = false;
    private syncing = false;
    private lastCoordsAt = new Map<string, string | null>();
    private lastDrawn = new Map<string, Feature[]>();
    /** What is on the map, to redraw after a basemap change */
    private shown: Feature[] | null = null;
    private readonly onStyle = (): void => {
        if (this.shown) this.draw(this.shown);
    };

    constructor(api: PluginAPI) {
        this.api = api;
    }

    start(): void {
        if (this.timer) return;
        this.closed = false;
        this.api.map.on('style.load', this.onStyle);
        void this.syncOnce();
        this.timer = setInterval(() => {
            void this.syncOnce();
        }, POLL_INTERVAL_MS);
    }

    stop(): void {
        this.closed = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.lastCoordsAt.clear();
        this.lastDrawn.clear();
        this.api.map.off('style.load', this.onStyle);
        this.removeLayers();
    }

    async syncOnce(): Promise<void> {
        const store = useLocatorStore();
        if (!store.enabled || !store.showHistoryOnMap) {
            this.removeLayers();
            return;
        }
        if (this.syncing) return;
        this.syncing = true;
        try {
            const portalUrl = store.settings.takPortalUrl.trim();
            if (!portalUrl) {
                this.draw([]);
                return;
            }

            const locators = await listLocators(portalUrl);
            if (!useLocatorStore().showHistoryOnMap) {
                this.removeLayers();
                return;
            }

            const active = locators.filter((l) => !l.archived && l.active !== false);
            const drawn: Feature[] = [];

            for (const locator of active) {
                const prevCoordsAt = this.lastCoordsAt.get(locator.id);
                const coordsAt = locator.lastCoordsAt ?? null;
                const needsHistory = coordsAt !== prevCoordsAt || !this.lastCoordsAt.has(locator.id);

                if (!locator.hasPositionPing && coordsAt == null) {
                    this.lastCoordsAt.delete(locator.id);
                    this.lastDrawn.delete(locator.id);
                    continue;
                }

                if (!needsHistory && !locator.hasPositionPing) {
                    const cached = this.lastDrawn.get(locator.id);
                    if (cached) drawn.push(...cached);
                    continue;
                }

                const history = await listHistory(portalUrl, locator.id);
                const overlayFeatures: Feature[] = [];
                for (const item of featuresForLocator(locator, history)) {
                    const norm = await normalizeAuthoredGeoJsonFeature(item.feature, item.id);
                    overlayFeatures.push(asOverlayFeature(norm));
                }
                this.lastDrawn.set(locator.id, overlayFeatures);
                this.lastCoordsAt.set(locator.id, coordsAt);
                drawn.push(...overlayFeatures);
            }

            const activeIds = new Set(active.map((l) => l.id));
            for (const id of this.lastCoordsAt.keys()) {
                if (!activeIds.has(id)) {
                    this.lastCoordsAt.delete(id);
                    this.lastDrawn.delete(id);
                }
            }

            if (!useLocatorStore().showHistoryOnMap) {
                this.removeLayers();
                return;
            }
            if (this.closed) return;
            this.draw(drawn);
        } catch (err) {
            console.warn('[locator-plugin] history map sync failed:', err);
        } finally {
            this.syncing = false;
            if (this.closed || !useLocatorStore().showHistoryOnMap) {
                this.removeLayers();
            }
        }
    }

    /**
     * Write this locator's current point and line into the active mission once.
     * The 15-second poll does not call this.
     */
    async postLocator(portalUrl: string, locator: Locator): Promise<void> {
        const mapStore = coreMap();
        if (!mapStore.mission?.meta.guid) {
            throw new Error('No active mission. Open a DataSync mission before posting.');
        }

        const history = await listHistory(portalUrl, locator.id);
        const features = featuresForLocator(locator, history);
        if (features.length === 0) {
            throw new Error(`"${locator.title}" has no positions to post.`);
        }

        for (const item of features) {
            await importAuthoredGeoJsonFeature(mapStore.worker.db, item.feature, item.id);
        }
    }

    private draw(features: Feature[]): void {
        this.shown = features;
        const map = this.api.map;
        const data: FeatureCollection = { type: 'FeatureCollection', features };
        try {
            const source = map.getSource(SOURCE);
            if (source && 'setData' in source) {
                (source as { setData(next: FeatureCollection): void }).setData(data);
            } else {
                map.addSource(SOURCE, { type: 'geojson', data });
            }
            for (const layer of LAYERS) {
                if (!map.getLayer(layer.id)) map.addLayer(layer);
            }
        } catch (err) {
            // The style is still loading: style.load or the next poll draws it
            console.warn('[locator-plugin] history draw deferred:', err);
        }
    }

    private removeLayers(): void {
        this.shown = null;
        const map = this.api.map;
        try {
            for (const layer of LAYERS) {
                if (map.getLayer(layer.id)) map.removeLayer(layer.id);
            }
            if (map.getSource(SOURCE)) map.removeSource(SOURCE);
        } catch (err) {
            console.warn('[locator-plugin] history remove failed:', err);
        }
    }
}

let activeSync: LocatorHistoryMapSync | null = null;

export function setLocatorHistoryMapSync(sync: LocatorHistoryMapSync | null): void {
    activeSync = sync;
}

export function getLocatorHistoryMapSync(): LocatorHistoryMapSync | null {
    return activeSync;
}
