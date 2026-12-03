import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('@clack/prompts', () => {
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    note: noop,
    confirm: vi.fn().mockResolvedValue(true),
    isCancel: () => false,
    cancel: noop,
    log: { info: noop, message: noop, warn: noop, error: vi.fn(), step: noop, success: noop },
    spinner: () => ({ start: noop, stop: noop }),
  };
});

vi.mock('picocolors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('picocolors')>();
  const plain = actual.createColors(false);
  return { ...actual, default: plain, createColors: () => plain };
});

vi.mock('../src/utils/telemetry.ts', () => ({
  track: vi.fn(),
  setVersion: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((agents: string[]) => agents),
}));

vi.mock('../src/sources/parser.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/parser.ts')>();
  return {
    ...actual,
    isRepoPrivate: vi.fn().mockResolvedValue(false),
    lookupGitHubRepo: vi.fn().mockResolvedValue({ private: false, fullName: null }),
  };
});

import { runAdd } from '../src/commands/add/add.ts';

const installUrl = 'https://registry.example.com/p/study-pack';
const baseUrl = `${installUrl}/.well-known/agent-skills`;

/** A legacy (v1) well-known index with one healthy and one undownloadable skill. */
function mockIndex() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const href = String(url);
    if (href === `${baseUrl}/index.json`) {
      return Response.json({
        skills: [
          { name: 'flashcards', description: 'Flashcards.', files: ['SKILL.md', 'deck.txt'] },
          { name: 'broken', description: 'Broken.', files: ['SKILL.md', 'missing.txt'] },
        ],
      });
    }
    if (href === `${baseUrl}/flashcards/SKILL.md`) {
      return new Response('---\nname: flashcards\ndescription: Flashcards.\n---\n# Flashcards');
    }
    if (href === `${baseUrl}/flashcards/deck.txt`) return new Response('Q: A?');
    if (href === `${baseUrl}/broken/SKILL.md`) {
      return new Response('---\nname: broken\ndescription: Broken.\n---\n# Broken');
    }
    return new Response('not found', { status: 404 });
  });
}

describe('add --json with a well-known source', () => {
  let project: string;
  let originalCwd: string;
  let printed: string[];

  /** The single JSON value `add --json` printed (blank spacer lines aside). */
  const output = () => {
    const values = printed.filter((line) => line.trimStart().startsWith('['));
    expect(values).toHaveLength(1);
    return JSON.parse(values[0]!);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    project = await mkdtemp(join(tmpdir(), 'wellknown-add-json-'));
    originalCwd = process.cwd();
    process.chdir(project);
    printed = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
      printed.push(String(value));
    });
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(project, { recursive: true, force: true });
  });

  it('prints an installed entry per skill instead of refusing the source', async () => {
    mockIndex();

    await runAdd([installUrl], {
      yes: true,
      json: true,
      agent: ['codex'],
      copy: true,
      skill: ['flashcards'],
    });

    expect(process.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(output()).toEqual([
      {
        name: 'flashcards',
        status: 'installed',
        source: installUrl,
        ref: null,
        hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        path: expect.stringContaining(join('.agents', 'skills', 'flashcards')),
        scope: 'project',
        agents: ['Codex'],
        mode: 'copy',
        security: null,
      },
    ]);
    await expect(
      readFile(join(project, '.agents', 'skills', 'flashcards', 'deck.txt'), 'utf-8')
    ).resolves.toBe('Q: A?');
    const lock = JSON.parse(await readFile(join(project, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.flashcards).toMatchObject({ sourceType: 'well-known' });
  });

  it('reports unmatched selectors as skipped and exits 1', async () => {
    mockIndex();

    await runAdd([installUrl], {
      yes: true,
      json: true,
      agent: ['codex'],
      copy: true,
      skill: ['flashcards', 'nope'],
    });

    expect(process.exitCode).toBe(1);
    expect(output()).toEqual([
      { name: 'nope', status: 'skipped', reason: 'No matching skill found in source' },
      expect.objectContaining({ name: 'flashcards', status: 'installed' }),
    ]);
  });

  it('still prints one JSON array when nothing matches', async () => {
    mockIndex();

    await expect(
      runAdd([installUrl], { yes: true, json: true, agent: ['codex'], skill: ['nope'] })
    ).rejects.toThrow('process.exit called');

    expect(process.exit).toHaveBeenCalledWith(1);
    expect(output()).toEqual([
      { name: 'nope', status: 'skipped', reason: 'No matching skill found in source' },
    ]);
    expect(existsSync(join(project, '.agents', 'skills'))).toBe(false);
  });

  it('reports a download failure as a failed entry', async () => {
    mockIndex();

    await expect(
      runAdd([installUrl], { yes: true, json: true, agent: ['codex'], skill: ['broken'] })
    ).rejects.toThrow('process.exit called');

    expect(process.exit).toHaveBeenCalledWith(1);
    expect(output()).toEqual([{ status: 'failed', error: expect.stringContaining('missing.txt') }]);
    expect(existsSync(join(project, '.agents', 'skills'))).toBe(false);
  });
});
