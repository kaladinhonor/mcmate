// Release fix 26 (Y02 + C35): one helper for "this test needs a built or sibling file".
//
// Two things went wrong before:
//  1. tests built the path from the wrong root (the package root instead of the install root, or `packages/` twice),
//     so in a clean open-source clone the file was "missing" and the test skipped without anyone noticing;
//  2. a missing build input was always a skip, even in CI, where every input must exist.
//
// Rule: with MCMATE_TEST_REQUIRE_BUILD=1 (CI sets it) a missing input is a FAILURE of the test that needs it, never a
// skip. Without the variable the test is skipped with a reason that names every path that was tried.
// Inputs that exist only in the private layout are not build inputs: use `privateInput`, which always skips.
import fs from 'node:fs'
import path from 'node:path'
import { INSTALL_ROOT, MC_AI_ROOT } from '../../config.js'

export const REQUIRE_BUILD_ENV = 'MCMATE_TEST_REQUIRE_BUILD'

export interface BuildInput {
  /** First existing candidate; undefined when none exists. */
  file: string | undefined
  /** Value for node:test `skip`: false (run) or the reason. Never a reason when the build is required. */
  skip: false | string
  /** The file; throws (so the test fails) when it is missing. */
  path(): string
  candidates: string[]
}

export interface BuildInputOptions {
  env?: NodeJS.ProcessEnv
  exists?: (p: string) => boolean
}

export function requireBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REQUIRE_BUILD_ENV] === '1'
}

/** A build output or sibling-package file a test needs. `name` is used in the skip reason and the failure. */
export function buildInput(name: string, candidates: string[], opts: BuildInputOptions = {}): BuildInput {
  const exists = opts.exists ?? fs.existsSync
  const file = candidates.find((f) => exists(f))
  const tried = candidates.join(', ')
  const reason = `${name} not found (tried: ${tried})`
  return {
    file,
    candidates,
    skip: file || requireBuild(opts.env ?? process.env) ? false : `${reason}; build it or set ${REQUIRE_BUILD_ENV}=1 to make this a failure`,
    path() {
      if (!file) throw new Error(`${reason}; ${REQUIRE_BUILD_ENV}=1 requires it (run the build first)`)
      return file
    },
  }
}

/** A file that exists only in the private layout: skipped in the open-source layout whatever the environment says. */
export function privateInput(name: string, file: string, exists: (p: string) => boolean = fs.existsSync): BuildInput {
  const found = exists(file) ? file : undefined
  return {
    file: found,
    candidates: [file],
    skip: found ? false : `${name} is private-layout only`,
    path() {
      if (!found) throw new Error(`${name} not found: ${file}`)
      return found
    },
  }
}

/** Sibling package folder names under the package root: private layout first, open-source layout second. */
export const MCP_PACKAGE_DIRS = ['minecraft-agent-mcp', 'mcp'] as const
export const VOICE_PACKAGE_DIRS = ['ses', 'voice'] as const

/** `<package root>/<minecraft-agent-mcp|mcp>/<rel>` (the open-source package root is already `<checkout>/packages`). */
export function mcpFile(rel: string, packageRoot: string = MC_AI_ROOT): string[] {
  return MCP_PACKAGE_DIRS.map((d) => path.join(packageRoot, d, rel))
}

/** `<package root>/<ses|voice>/<rel>`. */
export function voiceFile(rel: string, packageRoot: string = MC_AI_ROOT): string[] {
  return VOICE_PACKAGE_DIRS.map((d) => path.join(packageRoot, d, rel))
}

/** `<install root>/tools/<rel>`: tools/ sits at the checkout root in both layouts, never under `packages/`. */
export function toolsFile(rel: string, installRoot: string = INSTALL_ROOT): string[] {
  return [path.join(installRoot, 'tools', rel)]
}
