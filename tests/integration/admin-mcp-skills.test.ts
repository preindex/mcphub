jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { getSystemConfigDao } from '../../src/dao/index.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { initRoutes } from '../../src/routes/index.js';
import { initMiddlewares } from '../../src/middlewares/index.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import {
  closeAdminMcpHandler,
  handleAdminMcpRequest,
} from '../../src/services/adminMcp/handler.js';
import { ADMIN_MCP_ENV } from '../../src/services/adminMcp/settings.js';
import {
  buildSkillSnapshot,
  readSkillSnapshotByName,
  removeSkill,
  saveSkillSnapshot,
} from '../../src/services/hostedSkillCatalog.js';
import { importRemoteSkill, searchSkillsCatalog } from '../../src/services/hostedSkillImport.js';
import type { SkillSearchResult } from '../../src/types/hostedSkill.js';
import type { McpSettings, SystemConfig } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  ...jest.requireActual('../../src/services/betterAuthConfig.js'),
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false, basePath: '/better-auth' })),
}));
// Only the two network-facing functions are replaced. Everything else in the import module,
// including SkillSearchError, stays real so the controllers' error mapping is unchanged.
jest.mock('../../src/services/hostedSkillImport.js', () => ({
  ...jest.requireActual('../../src/services/hostedSkillImport.js'),
  importRemoteSkill: jest.fn(),
  searchSkillsCatalog: jest.fn(),
}));

const mockedImportRemoteSkill = jest.mocked(importRemoteSkill);
const mockedSearchSkillsCatalog = jest.mocked(searchSkillsCatalog);

const READ_SKILL_TOOLS = [
  'list_skills',
  'get_skill',
  'discover_skills',
  'get_group_skills',
  'get_skill_file',
  'list_skill_revisions',
];
const WRITE_SKILL_TOOLS = [
  'import_skill',
  'upsert_skill',
  'update_skill_publication',
  'update_group_skills',
  'restore_skill_revision',
  'delete_skill',
];

const GROUP_ID = '3f1c9d2e-8a4b-4c6d-9e1f-2a3b4c5d6e7f';
const GROUP_NAME = 'ops-skills';
const IMPORT_URL = 'https://skills.sh/acme/skills/imported-kit';
const REFERENCE_DESCRIPTION = 'Reference skill with text, image and binary files';
const PUBLICATION_DESCRIPTION = 'Skill whose publication changes';
const REVISION_FIRST = 'Revision skill, first version';
const REVISION_SECOND = 'Revision skill, second version';
const DOOMED_DESCRIPTION = 'Skill that gets deleted';
const UPSERT_DESCRIPTION = 'Skill created inline through upsert_skill';
const UPSERT_REPLACEMENT_DESCRIPTION = 'Revision skill, replaced inline through upsert_skill';
const UPSERT_GUIDE = 'Use the inline skill.\n';
const FIXTURE_SKILLS = [
  'reference-kit',
  'publication-kit',
  'revision-kit',
  'doomed-kit',
  'imported-kit',
  'upserted-kit',
];
// PNG signature bytes: `image/png` by extension, so the preview is an image kind.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Not valid UTF-8, so the preview is binary.
const BINARY_BYTES = Buffer.from([0xff, 0xfe, 0x00, 0x81]);

let directory: string;
let settingsPath: string;
let app: express.Express;
let server: HttpServer;
let admin: Client;
const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  MCPHUB_DATA_DIR: process.env.MCPHUB_DATA_DIR,
  USE_DB: process.env.USE_DB,
  HUB_MODE: process.env.HUB_MODE,
  MCPHUB_REPLICA_MODE: process.env.MCPHUB_REPLICA_MODE,
  [ADMIN_MCP_ENV]: process.env[ADMIN_MCP_ENV],
};

const baseSystemConfig: SystemConfig = {
  routing: {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    enableBearerAuth: true,
    skipAuth: false,
  },
  adminMcp: { enabled: true, readOnly: false },
};

const setSystemConfig = async (patch: Partial<SystemConfig>) => {
  const current = await getSystemConfigDao().get();
  await getSystemConfigDao().update({ ...current, ...patch });
  clearSettingsCache();
};

type ToolResult = { isError: boolean; text: string; data: any };

const callJson = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
  const result = await admin.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
  return {
    isError: result.isError === true,
    text,
    data: result.isError ? undefined : JSON.parse(text),
  };
};

const toolNames = async () => (await admin.listTools()).tools.map((tool) => tool.name);

const manifest = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

/** upsert_skill arguments with a SKILL.md built from the same name and description. */
const upsertArgs = (
  name: string,
  description: string,
  extra: Array<{ path: string; content: string }> = [],
): Record<string, unknown> => ({
  name,
  files: [{ path: 'SKILL.md', content: manifest(name, description) }, ...extra],
});

/** Stores a Skill directly; a second call with the same name records a new revision. */
const writeSkill = (
  name: string,
  description: string,
  extra: Array<{ path: string; bytes: Buffer }> = [],
) => {
  const snapshot = buildSkillSnapshot(name, { type: 'directory', name }, [
    { path: 'SKILL.md', bytes: Buffer.from(manifest(name, description)) },
    ...extra,
  ]);
  saveSkillSnapshot(snapshot, () => true);
};

const removeFixture = (name: string) => {
  const existing = readSkillSnapshotByName(name);
  if (existing) removeSkill(existing.skill.id);
};

const idOf = (name: string): string => {
  const snapshot = readSkillSnapshotByName(name);
  if (!snapshot) throw new Error(`Fixture ${name} is missing`);
  return snapshot.skill.id;
};

/** Every test starts from the same Skills, with default publication and no group links. */
const seedFixtures = () => {
  for (const name of FIXTURE_SKILLS) removeFixture(name);
  writeSkill('reference-kit', REFERENCE_DESCRIPTION, [
    { path: 'docs/guide.md', bytes: Buffer.from('# Guide\n\nUse the reference.\n') },
    { path: 'assets/logo.png', bytes: PNG_BYTES },
    { path: 'data/blob.bin', bytes: BINARY_BYTES },
  ]);
  writeSkill('publication-kit', PUBLICATION_DESCRIPTION);
  writeSkill('revision-kit', REVISION_FIRST);
  writeSkill('revision-kit', REVISION_SECOND);
  writeSkill('doomed-kit', DOOMED_DESCRIPTION);
};

// A source URL with credentials and a query secret: the read must drop both.
const SOURCE_URL = 'https://user:pw-secret@skills.sh/acme/skills/imported-kit?token=query-secret';
const importedSnapshot = () =>
  buildSkillSnapshot(
    'imported-kit',
    { type: 'skills-sh', url: SOURCE_URL, commit: 'a'.repeat(40) },
    [{ path: 'SKILL.md', bytes: Buffer.from(manifest('imported-kit', 'Imported from skills.sh')) }],
  );

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-admin-skills-'));
  settingsPath = path.join(directory, 'settings.json');
  process.env.MCPHUB_SETTING_PATH = settingsPath;
  // Skills are stored under MCPHUB_DATA_DIR/skills, so the test never touches the repo's data dir.
  process.env.MCPHUB_DATA_DIR = path.join(directory, 'data');
  process.env.USE_DB = 'false';
  // The catalog runs only in single-instance mode (skillsAvailable).
  delete process.env.HUB_MODE;
  delete process.env.MCPHUB_REPLICA_MODE;
  delete process.env[ADMIN_MCP_ENV];
  const settings: McpSettings = {
    users: [
      { username: 'admin', password: 'unused-admin', isAdmin: true },
      { username: 'alice', password: 'unused-alice', isAdmin: false },
    ],
    mcpServers: {},
    groups: [{ id: GROUP_ID, name: GROUP_NAME, servers: [] }],
    bearerKeys: [
      {
        id: 'all-key',
        name: 'all-key',
        token: 'all-token',
        kind: 'system',
        enabled: true,
        accessType: 'all',
      },
    ],
    systemConfig: baseSystemConfig,
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());

  app = express();
  app.use(express.json());
  initMiddlewares(app);
  await initRoutes(app);
  app.post('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);
  app.get('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);
  app.delete('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);

  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const hubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  admin = new Client({ name: 'admin-mcp-skills-test', version: '1.0.0' });
  await admin.connect(
    new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp-admin`), {
      requestInit: { headers: { Authorization: 'Bearer all-token' } },
    }),
  );
});

beforeEach(() => {
  mockedImportRemoteSkill.mockReset();
  mockedImportRemoteSkill.mockImplementation(async () => importedSnapshot());
  mockedSearchSkillsCatalog.mockReset();
  mockedSearchSkillsCatalog.mockResolvedValue([]);
  seedFixtures();
});

afterEach(async () => {
  await setSystemConfig(baseSystemConfig);
  delete process.env[ADMIN_MCP_ENV];
});

afterAll(async () => {
  await admin?.close();
  await closeAdminMcpHandler();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
});

describe('skill tools in tools/list', () => {
  it('lists all twelve skill tools when the endpoint is writable', async () => {
    const names = await toolNames();
    expect(names).toEqual(expect.arrayContaining([...READ_SKILL_TOOLS, ...WRITE_SKILL_TOOLS]));
    const skillTools = names.filter((name) =>
      [...READ_SKILL_TOOLS, ...WRITE_SKILL_TOOLS].includes(name),
    );
    expect(skillTools).toHaveLength(12);
    expect(WRITE_SKILL_TOOLS).toHaveLength(6);
    expect(names).toContain('upsert_skill');
  });

  it('hides the six write skill tools in read-only mode and keeps the read tools', async () => {
    await setSystemConfig({ adminMcp: { enabled: true, readOnly: true } });
    const names = await toolNames();
    expect(names).toEqual(expect.arrayContaining(READ_SKILL_TOOLS));
    for (const name of WRITE_SKILL_TOOLS) expect(names).not.toContain(name);
  });

  it('refuses write skill calls in read-only mode and changes nothing', async () => {
    await setSystemConfig({ adminMcp: { enabled: true, readOnly: true } });
    const publication = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      enabled: false,
    });
    expect(publication.isError).toBe(true);
    expect(readSkillSnapshotByName('publication-kit')?.skill.enabled).toBe(true);

    const imported = await callJson('import_skill', { url: IMPORT_URL });
    expect(imported.isError).toBe(true);
    expect(mockedImportRemoteSkill).not.toHaveBeenCalled();
  });

  it('refuses upsert_skill in read-only mode for both a new name and a replacement', async () => {
    await setSystemConfig({ adminMcp: { enabled: true, readOnly: true } });
    const created = await callJson('upsert_skill', upsertArgs('upserted-kit', UPSERT_DESCRIPTION));
    expect(created.isError).toBe(true);
    expect(readSkillSnapshotByName('upserted-kit')).toBeUndefined();

    const replaced = await callJson(
      'upsert_skill',
      upsertArgs('publication-kit', UPSERT_REPLACEMENT_DESCRIPTION, []),
    );
    expect(replaced.isError).toBe(true);
    expect(readSkillSnapshotByName('publication-kit')?.skill.description).toBe(
      PUBLICATION_DESCRIPTION,
    );
  });
});

describe('skill read tools', () => {
  it('lists each skill with its listing fields and nothing else', async () => {
    const result = await callJson('list_skills');
    expect(result.isError).toBe(false);
    const skill = result.data.skills.find(
      (entry: { name: string }) => entry.name === 'reference-kit',
    );
    expect(Object.keys(skill).sort()).toEqual([
      'description',
      'enabled',
      'fileCount',
      'global',
      'groupIds',
      'id',
      'name',
      'owner',
      'sourceType',
      'version',
      'visibility',
    ]);
    expect(skill).toMatchObject({
      id: idOf('reference-kit'),
      name: 'reference-kit',
      description: REFERENCE_DESCRIPTION,
      owner: 'admin',
      visibility: 'private',
      enabled: true,
      global: false,
      groupIds: [],
      sourceType: 'directory',
      fileCount: 4,
    });
    expect(result.text).not.toContain('skill://mcphub/');
  });

  it('returns the same projection for a skill looked up by id and by name', async () => {
    const id = idOf('reference-kit');
    const byName = await callJson('get_skill', { skill: 'reference-kit' });
    const byId = await callJson('get_skill', { skill: id });
    expect(byName.isError).toBe(false);
    expect(byId.data).toEqual(byName.data);
    expect(byName.data).toMatchObject({
      id,
      name: 'reference-kit',
      description: REFERENCE_DESCRIPTION,
      owner: 'admin',
      visibility: 'private',
      enabled: true,
      global: false,
      groupIds: [],
      source: expect.objectContaining({ type: 'directory' }),
    });
  });

  it('leaks no internal fields from get_skill, including file URIs', async () => {
    const result = await callJson('get_skill', { skill: 'reference-kit' });
    const allowed = [
      'id',
      'name',
      'description',
      'owner',
      'visibility',
      'enabled',
      'global',
      'groupIds',
      'version',
      'source',
      'files',
      'sharedWithUsers',
      'sharedWithUserGroups',
    ];
    expect(Object.keys(result.data).filter((key) => !allowed.includes(key))).toEqual([]);
    const files = result.data.files as Array<Record<string, unknown>>;
    expect(files.map((file) => file.path).sort()).toEqual([
      'SKILL.md',
      'assets/logo.png',
      'data/blob.bin',
      'docs/guide.md',
    ]);
    for (const file of files) expect(Object.keys(file).sort()).toEqual(['digest', 'path', 'size']);
    expect(result.text).not.toContain('skill://mcphub/');
  });

  it('reports an error for a skill that does not exist', async () => {
    const result = await callJson('get_skill', { skill: 'missing-kit' });
    expect(result.isError).toBe(true);
  });

  it('projects discover_skills results from the catalog search', async () => {
    // The extra field stands in for an upstream field the projection must drop.
    const upstream = [
      {
        name: 'PDF helper',
        source: 'acme/skills',
        url: 'https://skills.sh/acme/skills/pdf-helper',
        installs: 42,
        extra: 'dropped',
      },
    ];
    mockedSearchSkillsCatalog.mockResolvedValueOnce(upstream as SkillSearchResult[]);
    const result = await callJson('discover_skills', { query: 'pdf' });
    expect(result.isError).toBe(false);
    expect(mockedSearchSkillsCatalog).toHaveBeenCalledWith('pdf');
    expect(result.data.results).toEqual([
      {
        name: 'PDF helper',
        source: 'acme/skills',
        url: 'https://skills.sh/acme/skills/pdf-helper',
        installs: 42,
      },
    ]);
  });

  it('returns SKILL.md as text and omits base64 for image and binary files', async () => {
    const manifestFile = await callJson('get_skill_file', {
      skill: 'reference-kit',
      path: 'SKILL.md',
    });
    expect(manifestFile.isError).toBe(false);
    expect(manifestFile.data).toEqual({
      path: 'SKILL.md',
      kind: 'text',
      text: manifest('reference-kit', REFERENCE_DESCRIPTION),
    });

    const image = await callJson('get_skill_file', {
      skill: 'reference-kit',
      path: 'assets/logo.png',
    });
    expect(image.data).toMatchObject({
      path: 'assets/logo.png',
      kind: 'image',
      mimeType: 'image/png',
    });
    expect(image.data).not.toHaveProperty('base64');
    expect(image.text).not.toContain(PNG_BYTES.toString('base64'));

    const binary = await callJson('get_skill_file', {
      skill: 'reference-kit',
      path: 'data/blob.bin',
    });
    expect(binary.data).toEqual({ path: 'data/blob.bin', kind: 'binary' });
    expect(binary.data).not.toHaveProperty('base64');
    expect(binary.text).not.toContain(BINARY_BYTES.toString('base64'));
  });

  it('lists revisions newest first with the live one marked current', async () => {
    const result = await callJson('list_skill_revisions', { skill: 'revision-kit' });
    expect(result.isError).toBe(false);
    expect(result.data.skill).toEqual({ id: idOf('revision-kit'), name: 'revision-kit' });
    expect(result.data.revisions).toHaveLength(2);
    expect(result.data.revisions[0]).toMatchObject({ revision: 2, current: true, fileCount: 1 });
    expect(result.data.revisions[1]).toMatchObject({ revision: 1, current: false });
    expect(result.data.revisions[0].version).not.toBe(result.data.revisions[1].version);
  });
});

describe('group skill links', () => {
  it('links and unlinks a skill by group id and by group name', async () => {
    const skillId = idOf('reference-kit');

    const before = await callJson('get_group_skills', { group: GROUP_ID });
    expect(before.data.group).toEqual({ id: GROUP_ID, name: GROUP_NAME });
    expect(before.data.skills.map((skill: { name: string }) => skill.name)).not.toContain(
      'reference-kit',
    );

    const added = await callJson('update_group_skills', { group: GROUP_NAME, add: [skillId] });
    expect(added.isError).toBe(false);
    expect(added.data).toMatchObject({ applied: true });
    expect(added.data.skills.map((skill: { name: string }) => skill.name)).toContain(
      'reference-kit',
    );
    expect(readSkillSnapshotByName('reference-kit')?.skill.groupIds).toEqual([GROUP_ID]);

    const byId = await callJson('get_group_skills', { group: GROUP_ID });
    const byName = await callJson('get_group_skills', { group: GROUP_NAME });
    expect(byId.data.group).toEqual({ id: GROUP_ID, name: GROUP_NAME });
    expect(byName.data).toEqual(byId.data);
    expect(byId.data.skills.map((skill: { name: string }) => skill.name)).toContain(
      'reference-kit',
    );
    expect(byId.data.unavailableServers).toEqual([]);

    const removed = await callJson('update_group_skills', { group: GROUP_ID, remove: [skillId] });
    expect(removed.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('reference-kit')?.skill.groupIds).toEqual([]);
  });

  it('refuses a link to an unknown skill and changes no group', async () => {
    const result = await callJson('update_group_skills', {
      group: GROUP_ID,
      add: ['00000000-0000-4000-8000-000000000000'],
    });
    expect(result.isError).toBe(true);
    expect(readSkillSnapshotByName('reference-kit')?.skill.groupIds).toEqual([]);
  });
});

describe('update_skill_publication', () => {
  it('toggles enabled without confirm', async () => {
    const disabled = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      enabled: false,
    });
    expect(disabled.data).toMatchObject({
      applied: true,
      skill: { name: 'publication-kit', enabled: false },
    });
    expect(readSkillSnapshotByName('publication-kit')?.skill.enabled).toBe(false);

    const enabled = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      enabled: true,
    });
    expect(enabled.data).toMatchObject({ applied: true, skill: { enabled: true } });
    expect(readSkillSnapshotByName('publication-kit')?.skill.enabled).toBe(true);
  });

  it('applies group_ids without confirm', async () => {
    const result = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      group_ids: [GROUP_ID],
    });
    expect(result.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('publication-kit')?.skill.groupIds).toEqual([GROUP_ID]);
  });

  it.each([
    ['visibility', { visibility: 'public' }],
    ['global', { global: true }],
    ['shared_with_users', { shared_with_users: ['alice'] }],
    ['shared_with_user_groups', { shared_with_user_groups: ['ops-team'] }],
  ])('returns a preview without confirm when %s changes', async (_label, change) => {
    const preview = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      ...change,
    });
    expect(preview.isError).toBe(false);
    expect(preview.data).toMatchObject({ applied: false, confirmationRequired: true });

    const stored = readSkillSnapshotByName('publication-kit')?.skill;
    expect(stored).toMatchObject({ visibility: 'private', global: false });
    expect(stored?.sharedWithUsers).toBeUndefined();
    expect(stored?.sharedWithUserGroups).toBeUndefined();
  });

  it('applies visibility and sharing with confirm: true', async () => {
    const applied = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      visibility: 'group',
      shared_with_users: ['alice'],
      shared_with_user_groups: ['ops-team'],
      confirm: true,
    });
    expect(applied.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('publication-kit')?.skill).toMatchObject({
      visibility: 'group',
      sharedWithUsers: ['alice'],
      sharedWithUserGroups: ['ops-team'],
    });
  });

  it('applies global with confirm: true', async () => {
    const applied = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      global: true,
      confirm: true,
    });
    expect(applied.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('publication-kit')?.skill.global).toBe(true);
  });

  it('applies visibility public with confirm: true', async () => {
    const applied = await callJson('update_skill_publication', {
      skill: 'publication-kit',
      visibility: 'public',
      confirm: true,
    });
    expect(applied.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('publication-kit')?.skill.visibility).toBe('public');
  });
});

describe('skill revisions', () => {
  it('previews a restore without confirm, then restores with confirm: true', async () => {
    const preview = await callJson('restore_skill_revision', {
      skill: 'revision-kit',
      revision: 1,
    });
    expect(preview.data).toMatchObject({ applied: false, confirmationRequired: true });
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(REVISION_SECOND);

    const restored = await callJson('restore_skill_revision', {
      skill: 'revision-kit',
      revision: 1,
      confirm: true,
    });
    expect(restored.isError).toBe(false);
    expect(restored.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(REVISION_FIRST);

    const revisions = await callJson('list_skill_revisions', { skill: 'revision-kit' });
    expect(revisions.data.revisions).toHaveLength(3);
    expect(revisions.data.revisions[0]).toMatchObject({
      revision: 3,
      current: true,
      restoredFrom: 1,
    });
  });

  it('reports an error for a revision that does not exist', async () => {
    const result = await callJson('restore_skill_revision', {
      skill: 'revision-kit',
      revision: 9,
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(REVISION_SECOND);
  });
});

describe('delete_skill', () => {
  it('previews without confirm, then deletes with confirm: true', async () => {
    const preview = await callJson('delete_skill', { skill: 'doomed-kit' });
    expect(preview.data).toMatchObject({ applied: false, confirmationRequired: true });
    expect(readSkillSnapshotByName('doomed-kit')).toBeDefined();

    const deleted = await callJson('delete_skill', { skill: 'doomed-kit', confirm: true });
    expect(deleted.isError).toBe(false);
    expect(deleted.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('doomed-kit')).toBeUndefined();

    const gone = await callJson('get_skill', { skill: 'doomed-kit' });
    expect(gone.isError).toBe(true);
  });
});

describe('import_skill', () => {
  it('imports a remote Skill from its URL and redacts credentials from its source on read', async () => {
    const result = await callJson('import_skill', { url: IMPORT_URL });
    expect(result.isError).toBe(false);
    expect(mockedImportRemoteSkill).toHaveBeenCalledWith(IMPORT_URL);
    // The caller is the system key from settings (no owner), which the authenticator names 'system'.
    expect(result.data).toMatchObject({
      applied: true,
      skill: { name: 'imported-kit', owner: 'system', visibility: 'private' },
    });
    expect(readSkillSnapshotByName('imported-kit')?.skill.name).toBe('imported-kit');

    const read = await callJson('get_skill', { skill: 'imported-kit' });
    expect(read.data.source).toMatchObject({
      type: 'skills-sh',
      url: 'https://skills.sh/acme/skills/imported-kit?token=…',
    });
    for (const secret of ['pw-secret', 'query-secret']) {
      expect(read.text).not.toContain(secret);
      expect(result.text).not.toContain(secret);
    }
  });
});

describe('upsert_skill', () => {
  it('creates a new skill inline without confirm and serves its files via get_skill_file', async () => {
    const created = await callJson(
      'upsert_skill',
      upsertArgs('upserted-kit', UPSERT_DESCRIPTION, [
        { path: 'docs/guide.md', content: UPSERT_GUIDE },
      ]),
    );
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({
      applied: true,
      replaced: false,
      skill: {
        name: 'upserted-kit',
        description: UPSERT_DESCRIPTION,
        enabled: true,
        visibility: 'private',
      },
    });
    expect(typeof created.data.summary).toBe('string');
    expect(readSkillSnapshotByName('upserted-kit')?.skill.name).toBe('upserted-kit');

    // The returned skill is the same projection that get_skill reads back.
    const read = await callJson('get_skill', { skill: 'upserted-kit' });
    expect(created.data.skill).toEqual(read.data);

    const file = await callJson('get_skill_file', { skill: 'upserted-kit', path: 'docs/guide.md' });
    expect(file.isError).toBe(false);
    expect(file.data).toEqual({ path: 'docs/guide.md', kind: 'text', text: UPSERT_GUIDE });
  });

  it('previews replacement of an existing skill without confirm and leaves content unchanged', async () => {
    const before = await callJson('get_skill', { skill: 'publication-kit' });
    const preview = await callJson(
      'upsert_skill',
      upsertArgs('publication-kit', UPSERT_REPLACEMENT_DESCRIPTION, [
        { path: 'docs/guide.md', content: UPSERT_GUIDE },
      ]),
    );
    expect(preview.isError).toBe(false);
    expect(preview.data).toMatchObject({
      applied: false,
      confirmationRequired: true,
      existing: {
        id: idOf('publication-kit'),
        name: 'publication-kit',
        version: before.data.version,
        fileCount: 1,
      },
    });
    expect(preview.data).toHaveProperty('summary');
    expect(preview.data).toHaveProperty('requestedFiles');
    expect(preview.data).toHaveProperty('next');

    const stored = readSkillSnapshotByName('publication-kit')?.skill;
    expect(stored?.description).toBe(PUBLICATION_DESCRIPTION);
    expect(stored?.version).toBe(before.data.version);
    const file = await callJson('get_skill_file', {
      skill: 'publication-kit',
      path: 'docs/guide.md',
    });
    expect(file.isError).toBe(true);
    const revisions = await callJson('list_skill_revisions', { skill: 'publication-kit' });
    expect(revisions.data.revisions).toHaveLength(1);
  });

  it('replaces an existing skill with confirm: true, creates a new revision, and supports rollback via restore_skill_revision', async () => {
    const replaced = await callJson('upsert_skill', {
      ...upsertArgs('revision-kit', UPSERT_REPLACEMENT_DESCRIPTION),
      confirm: true,
    });
    expect(replaced.isError).toBe(false);
    expect(replaced.data).toMatchObject({
      applied: true,
      replaced: true,
      skill: { name: 'revision-kit', description: UPSERT_REPLACEMENT_DESCRIPTION },
    });
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(
      UPSERT_REPLACEMENT_DESCRIPTION,
    );

    const afterReplace = await callJson('list_skill_revisions', { skill: 'revision-kit' });
    expect(afterReplace.data.revisions).toHaveLength(3);
    expect(afterReplace.data.revisions[0]).toMatchObject({ revision: 3, current: true });

    // Revision 2 is the state before the upsert, so restoring it is the rollback.
    const rolledBack = await callJson('restore_skill_revision', {
      skill: 'revision-kit',
      revision: 2,
      confirm: true,
    });
    expect(rolledBack.data).toMatchObject({ applied: true });
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(REVISION_SECOND);

    const afterRestore = await callJson('list_skill_revisions', { skill: 'revision-kit' });
    expect(afterRestore.data.revisions).toHaveLength(4);
    expect(afterRestore.data.revisions[0]).toMatchObject({
      revision: 4,
      current: true,
      restoredFrom: 2,
    });
  });

  it('rejects upsert_skill with a stale expected_version', async () => {
    const staleVersion = (await callJson('get_skill', { skill: 'revision-kit' })).data.version;
    // Another writer replaces the Skill, so staleVersion no longer matches the live version.
    writeSkill('revision-kit', 'Revision skill, changed by another writer');
    const current = await callJson('get_skill', { skill: 'revision-kit' });
    expect(current.data.version).not.toBe(staleVersion);

    const stale = await callJson('upsert_skill', {
      ...upsertArgs('revision-kit', UPSERT_REPLACEMENT_DESCRIPTION),
      expected_version: staleVersion,
      confirm: true,
    });
    expect(stale.isError).toBe(true);
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(
      'Revision skill, changed by another writer',
    );
    expect(readSkillSnapshotByName('revision-kit')?.skill.version).toBe(current.data.version);

    // The current version is accepted, so the guard rejects only stale values.
    const fresh = await callJson('upsert_skill', {
      ...upsertArgs('revision-kit', UPSERT_REPLACEMENT_DESCRIPTION),
      expected_version: current.data.version,
      confirm: true,
    });
    expect(fresh.isError).toBe(false);
    expect(fresh.data).toMatchObject({ applied: true, replaced: true });
  });

  it('rejects upsert_skill when SKILL.md frontmatter name mismatches or files is empty', async () => {
    const mismatch = await callJson('upsert_skill', {
      name: 'upserted-kit',
      files: [{ path: 'SKILL.md', content: manifest('other-kit', UPSERT_DESCRIPTION) }],
    });
    expect(mismatch.isError).toBe(true);
    expect(readSkillSnapshotByName('upserted-kit')).toBeUndefined();

    // An empty file list on a replacement must not wipe the live Skill.
    const empty = await callJson('upsert_skill', {
      name: 'revision-kit',
      files: [],
      confirm: true,
    });
    expect(empty.isError).toBe(true);
    expect(readSkillSnapshotByName('revision-kit')?.skill.description).toBe(REVISION_SECOND);
  });

  it('rejects upsert_skill with an unsafe file path and stores nothing', async () => {
    const result = await callJson(
      'upsert_skill',
      upsertArgs('upserted-kit', UPSERT_DESCRIPTION, [{ path: '../escape.md', content: 'x' }]),
    );
    expect(result.isError).toBe(true);
    expect(readSkillSnapshotByName('upserted-kit')).toBeUndefined();
  });
});

describe('skill tool dispatch', () => {
  it('dispatches every skill tool with valid arguments without a schema error', async () => {
    const referenceId = idOf('reference-kit');
    const calls: Array<[string, Record<string, unknown>]> = [
      ['list_skills', {}],
      ['get_skill', { skill: 'reference-kit' }],
      ['discover_skills', { query: 'pdf' }],
      ['get_group_skills', { group: GROUP_NAME }],
      ['get_skill_file', { skill: 'reference-kit', path: 'SKILL.md' }],
      ['list_skill_revisions', { skill: 'revision-kit' }],
      ['update_group_skills', { group: GROUP_NAME, add: [referenceId] }],
      ['update_skill_publication', { skill: 'publication-kit', enabled: true }],
      ['upsert_skill', upsertArgs('publication-kit', PUBLICATION_DESCRIPTION)],
      ['restore_skill_revision', { skill: 'revision-kit', revision: 1 }],
      ['delete_skill', { skill: 'doomed-kit' }],
      ['import_skill', { url: IMPORT_URL }],
    ];
    const schemaError = /not a supported argument|must be|is required|must not be empty/;
    for (const [name, args] of calls) {
      const result = await callJson(name, args);
      expect(result.text).not.toMatch(schemaError);
      expect(result.isError).toBe(false);
    }
    expect(WRITE_SKILL_TOOLS.every((name) => calls.some(([tool]) => tool === name))).toBe(true);
    expect(READ_SKILL_TOOLS.every((name) => calls.some(([tool]) => tool === name))).toBe(true);
  });
});
