// Side-effect module, imported FIRST by index.ts so legacy env names are migrated before any module reads env.
import { migrateLegacyEnv } from './env-compat.js'
import { rootDir } from './settings/paths.js'

migrateLegacyEnv(rootDir())
