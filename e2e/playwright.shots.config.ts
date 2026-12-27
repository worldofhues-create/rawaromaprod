import base from './playwright.config';

/* The picture tools (*.shots.ts) are not walks and are not in the normal run: the normal config matches
 * *.spec.ts only. Run one with:  npx playwright test -c e2e/playwright.shots.config.ts --project=chromium-1440 */
export default { ...base, testMatch: '**/*.shots.ts' };
