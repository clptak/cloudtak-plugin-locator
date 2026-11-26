/**
 * The running CloudTAK app, for what the Plugin API does not offer. The stores are
 * reached through Pinia's private registry (see host.ts), so check this after upgrades.
 */
import { ref } from 'vue';
import type { PluginAPI } from '@tak-ps/cloudtak';
import type { useMapStore } from '@/stores/map.ts';
import type { useFloatStore } from '@/stores/float.ts';
import { hostStore } from './host.ts';

let bound: PluginAPI | null = null;

export function bindCore(api: PluginAPI): void {
    bound = api;
}

function api(): PluginAPI {
    if (!bound) throw new Error('Locator is not installed');
    return bound;
}

export function coreMap(): ReturnType<typeof useMapStore> {
    return hostStore<ReturnType<typeof useMapStore>>(api(), 'cloudtak');
}

export function coreFloat(): ReturnType<typeof useFloatStore> {
    return hostStore<ReturnType<typeof useFloatStore>>(api(), 'float');
}

// The same breakpoint CloudTAK's map uses
function narrow(): boolean {
    return window.innerWidth <= 576 || window.innerHeight <= 576;
}

/** True when CloudTAK is in its mobile layout. */
export const isMobile = ref(narrow());
window.addEventListener('resize', () => { isMobile.value = narrow(); });
