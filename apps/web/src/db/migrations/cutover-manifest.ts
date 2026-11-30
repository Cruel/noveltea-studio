import { type CatalogPlan, manifestDigest } from './catalog-plan'

export const cutoverSchemaVersion = '0005_repository_catalog'
export interface CutoverManifest {
  version: 1
  catalog: CatalogPlan
  /** The offline inventory supplied by the storage converter (#52).
   * The entire manifest, not just the catalog section, binds all three receipts. */
  inventory: unknown
  /** Exact offline Pi relocation target digest, only when flat sessions exist. */
  piLayoutSha256?: string
}
export function verifyManifestDigest(manifest: CutoverManifest, approvedSha256: string) {
  if (manifest.version !== 1 || manifest.catalog?.version !== 1 ||
    !manifest.catalog.generationId || !/^[a-f0-9]{64}$/.test(approvedSha256) ||
    manifestDigest(manifest) !== approvedSha256)
    throw new Error('Cutover manifest does not match the approved generation digest')
}
