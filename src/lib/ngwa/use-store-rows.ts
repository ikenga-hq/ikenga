// The Store's rows: registry packages plus the signed catalog's git / npx
// entries. The Store page lists them and the sidebar counts them; both read
// this, so a count and its list are the same rows.

import { useMemo } from 'react';
import { markBrokenEntries, useBrokenPkgs } from '@/lib/ngwa/broken-pkgs';
import {
	mergeCatalogIntoStore,
	type NgwaCatalogRow,
	type NgwaStoreEntry,
} from '@/lib/ngwa/enrichment';
import { type GroupId, groupOf, type StoreFrom, type StoreTrust } from '@/lib/ngwa/location';
import { useVaultEntries } from '@/lib/ngwa/use-vault-entries';
import { usePrimitiveCatalogResult } from '@/lib/registry/primitives';

/** `enabled: false` reads neither the catalog nor the vault. */
export function useStoreRows(storeCatalog: NgwaStoreEntry[], enabled = true) {
	// A verify failure is an error, never the bundled copy.
	const catalogQuery = usePrimitiveCatalogResult({ enabled });
	const vault = useVaultEntries(enabled);
	const broken = useBrokenPkgs();
	const catalog = catalogQuery.data?.entries;
	const rows = useMemo(() => {
		const merged = mergeCatalogIntoStore(storeCatalog, catalog ?? [], vault.entries);
		return { ...merged, registry: markBrokenEntries(merged.registry, broken) };
	}, [storeCatalog, catalog, vault.entries, broken]);
	return { ...rows, catalogQuery, vault };
}

export interface StoreFacets {
	group: GroupId;
	from: StoreFrom;
	trust: StoreTrust;
	text: string;
}

export const registryFacets = (c: NgwaStoreEntry): StoreFacets => ({
	group: groupOf(c.kind),
	from: 'registry',
	trust: c.trustFacet === 'unsigned' ? 'unsigned' : 'signed',
	text: `${c.name} ${c.displayName} ${c.description ?? ''}`,
});

/** The catalog's signature covers the entry, not the files it points at. */
export const catalogFacets = (r: NgwaCatalogRow): StoreFacets => ({
	group: groupOf(r.kind),
	from: r.source,
	trust: 'unsigned',
	text: `${r.name} ${r.description ?? ''} ${r.url} ${r.publisher ?? ''}`,
});

export interface StoreFilter {
	group?: GroupId | null;
	from?: StoreFrom | null;
	trust?: StoreTrust | null;
	search?: string;
}

export function passesStoreFilter(f: StoreFacets, on: StoreFilter): boolean {
	if (on.group && f.group !== on.group) return false;
	if (on.from && f.from !== on.from) return false;
	if (on.trust && f.trust !== on.trust) return false;
	const q = on.search?.trim().toLowerCase();
	return !q || f.text.toLowerCase().includes(q);
}
