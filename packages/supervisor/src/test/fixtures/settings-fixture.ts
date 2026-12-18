// Test settings with fake people (Task 12 B3a): import this FIRST in a test file so config.ts, people.ts and the
// prompts use these values instead of the local install's config. No real names, IDs or paths.
import { setInstallSettings } from '../../config.js'
import { parseSettings, type SettingsInput } from '../../settings/schema.js'

export const ALICE_DISCORD = '555555555555555555'
export const BOB_DISCORD = '666666666666666666'
export const OWNER_DISCORD = '777777777777777777'

export const TEST_SETTINGS_INPUT: SettingsInput = {
  version: 1,
  language: 'tr',
  botName: 'Botley',
  owner: { minecraftName: 'OwnerMc', displayName: 'Owner', forbiddenAccounts: ['OwnerMc'] },
  people: [
    { minecraftName: 'Bob', displayName: 'Bobby', discordId: BOB_DISCORD, role: 'friend' },
    { minecraftName: 'Alice', displayName: 'Ally', discordId: ALICE_DISCORD, sttAliases: ['alis'], role: 'friend' },
    { minecraftName: 'OwnerMc', displayName: 'Owner', discordId: OWNER_DISCORD, role: 'owner' },
  ],
  providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', claudeProfileDir: 'C:\\Users\\Public\\test-profile', subscriptionLogin: { acceptedRisk: true } } },
  roles: {
    player: { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'medium' },
    advisor: { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium' },
  },
  session: { subagentModel: 'claude-sonnet-5-5', autoCompactWindow: 100000 },
  advisor: {
    enabled: true,
    budgetPerHour: 15,
    minIntervalSec: 120,
    timeoutSec: 45,
    periodicMin: 30,
    planTtlMin: 20,
    stuckMin: 10,
    research: { enabled: true, timeoutSec: 180, maxTurns: 16 },
  },
  budgets: { player: { maxCallsPerHour: 400, maxUsdPerHour: 0.5 }, human: { maxCallsPerHour: 600, maxUsdPerHour: 0.75 } },
  autonomy: { enabled: true, idleSec: 20, goals: ['hayatta kal', 'alet zinciri', 'arkadaş istekleri her zaman önce gelir'] },
  memory: { notesDir: 'data/test-notes', maxNoteBytes: 65536 },
  voice: { wakeWords: ['botley', 'bötley', 'bot ley', 'botlay', 'botle'], secondaryWakeWords: ['bot', 'botum'] },
}

export const TEST_SETTINGS = parseSettings(TEST_SETTINGS_INPUT, 'test settings')
setInstallSettings(TEST_SETTINGS)
