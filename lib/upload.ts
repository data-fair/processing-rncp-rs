import fs from 'fs-extra'
import path from 'node:path'
import util from 'node:util'
import FormData from 'form-data'
import { formatBytes } from '@data-fair/lib-utils/format/bytes.js'
import type { RncpRsProcessingContext } from './context.ts'
import { getRepertoire, type Field } from './repertoires/index.ts'
import { DATASET_CREATOR, DATASET_FREQUENCY, DATASET_LICENSE, DATASET_ORIGIN } from './repertoires/common.ts'

/**
 * Force data-fair's legacy key-escaping algorithm so CSV headers become dataset keys verbatim
 * (case preserved), instead of the current default that slugifies them to lower-case
 * (`ID_FICHE` -> `id_fiche`). The legacy datasets (koumoul.com/.../competences-rncp & competences-rs)
 * were created this way, so the historical columns keep their exact upper-case keys and the
 * recreated datasets stay 100 % compatible. New columns are authored with lower-case keys in the
 * répertoire schemas, so legacy escaping leaves them lower-case.
 */
export const ANALYSIS = { escapeKeyAlgorithm: 'legacy' as const }

/**
 * data-fair indexing can run for tens of minutes on large files; the default `waitForJournal`
 * timeout (5 min) is far too short and the run would abort mid-indexing. Wait up to 45 min for
 * finalisation instead.
 */
const FINALIZE_TIMEOUT = 45 * 60 * 1000

/**
 * Strip the `extract` function: under the legacy escaping algorithm the column `key` is already the
 * exact data-fair key (= the CSV header), so the curated metadata merges onto the analysed file
 * schema by an exact key match. `x-originalName` mirrors the header, as data-fair stores it.
 */
export const buildDataFairSchema = (fields: Field[]) => fields.map(({ extract, ...meta }) => ({
  ...meta,
  'x-originalName': meta.key
}))

/**
 * Send the generated CSV to data-fair with the curated schema inline, then re-apply that schema as
 * a PATCH once the dataset is finalised.
 *
 * Descriptive metadata (title, description, summary, creator, license, origin, frequency) and the
 * escaping algorithm are sent **only on creation**: they initialise the dataset and must not
 * overwrite manual edits on subsequent updates. The source modification date (`modified`) is the
 * only metadata refreshed on every run, so the dataset always reflects the source date.
 *
 * The curated schema is sent **inline with the file** (and re-applied as a PATCH afterwards). Under
 * the legacy escaping algorithm the column `key` equals the CSV header verbatim, so data-fair's
 * file analysis matches our fields by key and keeps their metadata (title, description, separator,
 * x-refersTo) through the single indexing pass — see `ANALYSIS` / `buildDataFairSchema`. The only
 * property the analysis drops is `enum`; that is why the schema is re-applied as a PATCH once the
 * dataset is finalised. Because everything else was already applied inline, the PATCH differs only
 * by `enum` (an « innocuous » property in data-fair) and does NOT retrigger indexing. Sending the
 * schema *only* as a post-finalisation PATCH (as before) would introduce `separator`/`x-refersTo`
 * after the fact — both « breaking » properties — forcing a full second re-index that can take tens
 * of minutes and time the run out.
 *
 * On update, the schema (inline and PATCH) is only applied when the `updateSchema` option
 * (case « Mettre à jour le schéma ») is checked, to preserve manual edits otherwise. On create it
 * is always applied.
 *
 * The dataset stays a file dataset; its id and type are preserved on update. `topics` (thématiques)
 * et `relatedDatasets` ne sont pas gérés ici : ils référencent des identifiants propres à l'instance
 * data-fair et restent à renseigner manuellement.
 *
 * @param sourceModified modification date of the source export on data.gouv.fr (YYYY-MM-DD).
 */
export const upload = async (context: RncpRsProcessingContext, csvPath: string, sourceModified?: string): Promise<void> => {
  const { processingConfig, axios, log, patchConfig, ws } = context
  const repertoire = getRepertoire(processingConfig.processFile)
  const schema = buildDataFairSchema(repertoire.schema)
  const isUpdate = processingConfig.datasetMode === 'update'
  // Apply our curated schema on create, and on update only when the user opted in (« Mettre à jour le schéma »).
  const applySchema = !isUpdate || !!processingConfig.updateSchema

  await log.step(isUpdate ? 'Mise à jour du jeu de données' : 'Création du jeu de données')

  const formData = new FormData()
  // Always refresh the source modification date so the dataset reflects the data.gouv export date.
  if (sourceModified) formData.append('modified', sourceModified)
  // Descriptive metadata and the escaping algorithm only initialise the dataset, never overwrite it.
  if (!isUpdate) {
    formData.append('title', processingConfig.dataset?.title || repertoire.datasetTitle)
    formData.append('description', repertoire.datasetDescription)
    formData.append('summary', repertoire.datasetSummary)
    formData.append('creator', DATASET_CREATOR)
    formData.append('frequency', DATASET_FREQUENCY)
    formData.append('license', JSON.stringify(DATASET_LICENSE))
    formData.append('origin', DATASET_ORIGIN)
    // Pin the legacy escaping algorithm so the file analysis keeps CSV headers as keys verbatim.
    formData.append('analysis', JSON.stringify(ANALYSIS))
  }
  // Send the curated schema inline (before the file part, so the multipart field is parsed): its
  // metadata folds into the single indexing pass instead of forcing a second re-index (see above).
  if (applySchema) formData.append('schema', JSON.stringify(schema))
  formData.append('file', fs.createReadStream(csvPath), { filename: path.parse(csvPath).base })

  const getLength = util.promisify(formData.getLength.bind(formData))
  const contentLength = await getLength()
  await log.info(`Chargement de ${formatBytes(contentLength ?? 0)}`)

  const datasetId = processingConfig.dataset?.id
  const url = (isUpdate && datasetId) ? `api/v1/datasets/${datasetId}` : 'api/v1/datasets'

  const dataset = (await axios({
    method: 'post',
    url,
    data: formData,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    headers: { ...formData.getHeaders(), 'content-length': contentLength }
  })).data

  if (isUpdate) {
    await log.info(`Jeu de données mis à jour, id="${dataset.id}", title="${dataset.title}"`)
  } else {
    await log.info(`Jeu de données créé, id="${dataset.id}", title="${dataset.title}"`)
    await patchConfig({ datasetMode: 'update', dataset: { id: dataset.id, title: dataset.title } })
  }

  // Re-apply the schema as a PATCH to restore `enum`, the only property the file analysis drops.
  // Everything else was already applied inline, so this PATCH is metadata-only and does not re-index.
  if (applySchema) {
    // Wait for the file import (with the inline schema) to finalise before patching or ending the run.
    if (dataset.status !== 'finalized') await ws.waitForJournal(dataset.id, 'finalize-end', FINALIZE_TIMEOUT)
    await log.step('Application du schéma')
    await axios.patch(`api/v1/datasets/${dataset.id}`, { schema })
    await log.info(`Schéma appliqué (${schema.length} colonnes)`)
  }
}
