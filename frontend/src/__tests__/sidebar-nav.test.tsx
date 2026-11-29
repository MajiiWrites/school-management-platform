// Sidebar main-options split (2026-11-29 redesign): the sidebar shows
// only the `main` options directly; every other route stays reachable
// behind the "More" toggle — nothing is deleted. navForRole still
// returns the full role-filtered list; `main` is a display flag only.
import { describe, expect, it } from 'vitest';
import { navForRole } from '../components/Layout';

const MAIN_FOR_ADMIN = [
  '/dashboard',
  '/classes',
  '/students',
  '/fees',
  '/messages',
  '/results',
  '/timetable',
  '/staff',
];

const BEHIND_MORE_FOR_ADMIN = [
  '/parents',
  '/admissions',
  '/homework',
  '/reports',
  '/sessions',
  '/exams',
  '/expenses',
  '/announcements',
  '/events',
  '/certificates',
  '/notifications',
  '/help',
  '/approvals',
  '/recycle-bin',
  '/change-history',
  '/settings',
  '/security',
];

describe('sidebar main options', () => {
  it('shows only the eight main options outside More for a school admin', () => {
    const main = navForRole('admin')
      .filter((n) => n.main)
      .map((n) => n.to);
    expect(main).toEqual(MAIN_FOR_ADMIN);
  });

  it('keeps every other route reachable behind More — nothing deleted', () => {
    const nav = navForRole('admin');
    for (const to of BEHIND_MORE_FOR_ADMIN) {
      const entry = nav.find((n) => n.to === to);
      expect(entry, to).toBeTruthy();
      expect(entry?.main, to).toBeFalsy();
    }
    // College Programs is also behind More (college orgs only).
    const programs = nav.find((n) => n.to === '/college/programs');
    expect(programs).toBeTruthy();
    expect(programs?.main).toBeFalsy();
    expect(programs?.collegeOnly).toBe(true);
  });

  it('keeps Platform Admin first and main for the owner', () => {
    const nav = navForRole('platform_admin');
    expect(nav[0].to).toBe('/platform');
    expect(nav[0].main).toBe(true);
    expect(navForRole('admin').some((n) => n.to === '/platform')).toBe(false);
    expect(navForRole('clerk').some((n) => n.to === '/platform')).toBe(false);
  });
});
