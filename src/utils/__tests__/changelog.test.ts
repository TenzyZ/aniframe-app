import { describe, it, expect } from 'vitest';
import {
  getChangelogEntries,
  getChangelogForVersion,
  hasStructuredChangelogMarkdown,
  parseChangelog,
  parseChangelogSections,
} from '../changelog';
import packageJson from '../../../package.json';

describe('changelog parser', () => {
  it('has an entry for the current version in the bundled CHANGELOG.md', () => {
    const latest = getChangelogForVersion();
    expect(latest?.version).toBe(packageJson.version);
    expect(getChangelogEntries()[0].version).toBe(packageJson.version);
    expect(latest?.sections.length).toBeGreaterThan(0);
    expect(latest?.sections.every((s) => s.items.length > 0)).toBe(true);
  });

  it('handles v-prefixed lookup and plain-line items without bullets', () => {
    const sample = `
# Changelog

## [v1.2.3] - 2026-12-01
### New
Added something cool
- Added bullet item
`;
    const parsed = parseChangelog(sample);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].version).toBe('1.2.3');
    expect(parsed[0].sections[0].items).toEqual([
      'Added something cool',
      'Added bullet item',
    ]);
  });

  it('parses standalone release notes bodies for the updater modal', () => {
    const notes = `### New
- Added brush import (\`.inkb\`)

### Bug Fixes
- Fixed micro-freezes`;

    expect(hasStructuredChangelogMarkdown(notes)).toBe(true);
    expect(hasStructuredChangelogMarkdown('Bug fixes and performance improvements.')).toBe(false);

    const sections = parseChangelogSections(notes);
    expect(sections).toEqual([
      { title: 'New', items: ['Added brush import (`.inkb`)'] },
      { title: 'Bug Fixes', items: ['Fixed micro-freezes'] },
    ]);
  });
});
