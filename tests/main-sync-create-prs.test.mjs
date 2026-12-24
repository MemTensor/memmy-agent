import { describe, expect, it } from 'vitest';
import { createSyncPullRequests } from '../scripts/main-sync/create-prs.mjs';

const sourceSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);

function fixture(overrides = {}) {
  const branches = new Map(Object.entries({
    'v1.2.8': { object: { sha: targetSha } },
    'v1.2.9': { object: { sha: targetSha } },
    'v1.3.0': { object: { sha: targetSha } },
    ...overrides.branches,
  }));
  const pulls = new Map(Object.entries(overrides.pulls ?? {}));
  const calls = [];
  let nextPr = 1000;
  const api = {
    listBranches() {
      return [...branches.keys()];
    },
    ref(path) {
      if (path === `/compare/${sourceSha}...${targetSha}?per_page=1`) {
        return { merge_base_commit: { sha: overrides.mergeBase ?? targetSha } };
      }
      calls.push(['main', path]);
      if (path !== '/git/ref/heads/main') throw new Error('Unexpected main ref');
      return { object: { sha: sourceSha } };
    },
    refOrNull(path) {
      if (path === '/releases/latest') return overrides.latest ? { tag_name: overrides.latest } : null;
      calls.push(['ref', path]);
      const key = decodeURIComponent(path.split('/git/ref/heads/')[1]);
      return branches.get(key) ?? null;
    },
    createRef(branch, sha) {
      calls.push(['createRef', branch, sha]);
      branches.set(branch, { object: { sha } });
      return { ref: `refs/heads/${branch}` };
    },
    openPulls(branch, target) {
      calls.push(['openPulls', branch, target]);
      return pulls.get(target) ?? [];
    },
    createPull(branch, target, sha, releaseId) {
      calls.push(['createPull', branch, target, sha, releaseId]);
      const pull = { number: nextPr++, head: { ref: branch, sha }, base: { ref: target } };
      pulls.set(target, [pull]);
      return pull;
    },
  };
  return { api, calls };
}

const config = { targets: ['v1.2.7', 'v1.2.8', 'v1.2.9', 'v1.3.0'] };
const request = { kind: 'memmy.main-sync-request', repository: 'MemTensor/memmy-agent', tag: 'v1.2.7', sourceSha, releaseId: 451415117 };

describe('direct main-sync PR producer', () => {
  it('stops before writes if a release version is ambiguous', () => {
    const f = fixture({ latest: 'v1.03.1' });
    expect(() => createSyncPullRequests({ api: f.api, request })).toThrow(/Invalid release tag/);
    expect(() => createSyncPullRequests({ api: f.api, request: { ...request, tag: 'main' } })).toThrow(/Invalid release tag/);
    expect(f.calls).toEqual([['main', '/git/ref/heads/main']]);
  });

  it('discovers only strictly newer development versions before any branch or PR operations', () => {
    const f = fixture({ branches: Object.fromEntries([
      'v1.2.901', 'v1.3.1', 'v1.3.2', 'v1.3.10', 'v1.10.0', 'v2.0.0',
      'release/v1.4.0', 'sync/main-to-v1.4.0', 'v1.3.02', 'v1.4.0-rc.1', 'v1.4.0_bugfix',
    ].map(name => [name, { object: { sha: targetSha } }])) });
    createSyncPullRequests({ api: f.api, request: { ...request, tag: 'v1.3.1' }, log: () => {} });
    const expected = ['v1.3.2', 'v1.3.10', 'v1.10.0', 'v2.0.0'];
    expect(f.calls.filter(([call]) => call === 'openPulls').map(call => call[2])).toEqual(expected);
    expect(f.calls.filter(([call]) => call === 'createPull').map(call => call[2])).toEqual(expected);
    expect(f.calls.filter(([call]) => call === 'createRef').map(call => call[1]))
      .toEqual(expected.map(target => 'sync/main-to-' + target));
  });

  it('never reopens retired versions when recovering an older release', () => {
    const f = fixture({ latest: 'v1.3.0' });
    createSyncPullRequests({ api: f.api, config, request });
    expect(f.calls).toEqual([['main', '/git/ref/heads/main']]);
  });

  it('compares patch numbers numerically even before the draft is published', () => {
    const f = fixture({ latest: 'v1.2.7', branches: { 'v1.2.10': { object: { sha: targetSha } } } });
    createSyncPullRequests({ api: f.api, request: { ...request, tag: 'v1.2.9' }, log: () => {} });
    expect(f.calls.filter(([call]) => call === 'createPull').map(call => call[2])).toEqual(['v1.3.0', 'v1.2.10']);
  });

  it('does not leave a sync branch if the target already contains main', () => {
    const f = fixture({ mergeBase: sourceSha, branches: { 'v1.3.2': { object: { sha: sourceSha } } } });
    const results = createSyncPullRequests({ api: f.api, request });
    expect(results.every(item => item.reason === 'already_up_to_date')).toBe(true);
    expect(f.calls.filter(([call]) => call.startsWith('create'))).toHaveLength(0);
  });

  it('creates one branch and PR for each existing future target and skips the released target', () => {
    const f = fixture();
    const result = createSyncPullRequests({ api: f.api, config, request, log: () => {} });
    expect(result).toEqual([
      { target: 'v1.2.7', action: 'skipped', reason: 'released_target' },
      { target: 'v1.2.8', branch: 'sync/main-to-v1.2.8', action: 'created_pr', prNumber: 1000, branchAction: 'created' },
      { target: 'v1.2.9', branch: 'sync/main-to-v1.2.9', action: 'created_pr', prNumber: 1001, branchAction: 'created' },
      { target: 'v1.3.0', branch: 'sync/main-to-v1.3.0', action: 'created_pr', prNumber: 1002, branchAction: 'created' },
    ]);
    expect(f.calls.filter(call => call[0] === 'createPull')).toHaveLength(3);
    expect(f.calls.filter(call => call[0] === 'createRef')).toHaveLength(3);
  });

  it('reuses an existing PR and never rewrites an existing branch head', () => {
    const f = fixture({
      branches: { 'sync/main-to-v1.2.8': { object: { sha: 'c'.repeat(40) } } },
      pulls: { 'v1.2.9': [{ number: 930 }] },
    });
    const result = createSyncPullRequests({ api: f.api, config, request, log: () => {} });
    expect(result).toContainEqual({ target: 'v1.2.8', branch: 'sync/main-to-v1.2.8', action: 'skipped', reason: 'existing_head_differs', existingSha: 'c'.repeat(40), sourceSha });
    expect(result).toContainEqual({ target: 'v1.2.9', branch: 'sync/main-to-v1.2.9', action: 'reused_pr', prNumber: 930 });
    expect(f.calls.filter(call => call[0] === 'createRef')).toHaveLength(1);
    expect(f.calls.filter(call => call[0] === 'createPull')).toHaveLength(1);
  });

  it('skips a target whose release branch does not exist', () => {
    const f = fixture({ branches: { 'v1.2.9': null } });
    const result = createSyncPullRequests({ api: f.api, config, request, log: () => {} });
    expect(result).toContainEqual({ target: 'v1.2.9', action: 'skipped', reason: 'target_branch_missing' });
  });
});
