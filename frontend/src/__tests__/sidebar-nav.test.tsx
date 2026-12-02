// Sidebar main-options split (2026-12-02 trim): the sidebar shows only
// the `main` options; there is no "More" toggle anymore. Every other
// route still exists in the nav list and opens by direct link — nothing
// is deleted. navForRole still returns the full role-filtered list;
// `main` is a display flag only.
import { describe, expect, it } from 'vitest';
import { navForRole } from '../components/Layout';

const MAIN_FOR_ADMIN = [
  '/dashboard',
  '/classes',
  '/students',
  '/teachers',
  '/fees',
  '/messages',
  '/results',
  '/exams',
  '/timetable',
  '/staff',
];

const NOT_IN_SIDEBAR_FOR_ADMIN = [
  '/parents',
  '/admissions',
  '/homework',
  '/reports',
  '/sessions',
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
  it('shows only the ten main options for a school admin', () => {
    const main = navForRole('admin')
      .filter((n) => n.main)
      .map((n) => n.to);
    expect(main).toEqual(MAIN_FOR_ADMIN);
  });

  it('keeps every other route in the nav list — sidebar shows main only, nothing deleted', () => {
    const nav = navForRole('admin');
    for (const to of NOT_IN_SIDEBAR_FOR_ADMIN) {
      const entry = nav.find((n) => n.to === to);
      expect(entry, to).toBeTruthy();
      expect(entry?.main, to).toBeFalsy();
    }
    // College Programs is also outside the sidebar (college orgs only).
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
