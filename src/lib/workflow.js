// Writes .github/workflows/deploy.yml for a project.
const ACTIONS = {
  checkout: 'actions/checkout@v7',
  node: 'actions/setup-node@v7',
  cache: 'actions/cache@v6',
  php: 'shivammathur/setup-php@v2',
};

/** JSON strings are valid YAML; "${{" would be run by GitHub, so it is not allowed */
const q = (v) => {
  if (String(v).includes('${{')) throw new Error('A value contains "${{", which cannot be used.');
  return JSON.stringify(String(v));
};
const secret = (name) => `\${{ secrets.${name} }}`;
const step = (name, run, { env = {}, when, id } = {}) =>
  [
    `      - name: ${name}`,
    id && `        id: ${id}`,
    when && `        if: ${when}`,
    Object.keys(env).length && `        env:\n${Object.entries(env).map(([k, v]) => `          ${k}: ${v}`).join('\n')}`,
    `        run: ${run}`,
  ].filter(Boolean).join('\n');

const SH = 'bash .github/deploy/deploy.sh';

export function buildCommand(p, siteUrl) {
  const run = p.lock === 'pnpm-lock.yaml' ? 'pnpm run build' : p.lock === 'yarn.lock' ? 'yarn run build' : 'npm run build';
  const path = new URL(siteUrl).pathname.replace(/\/*$/, '/');
  if (p.framework === 'nuxt') return 'npx nuxi generate';
  if (path === '/') return run;
  if (!/^[\w./~-]+$/.test(path)) throw new Error('The frontend folder has characters that cannot be used in a link.');
  const dash = p.lock === 'pnpm-lock.yaml' || p.lock === 'yarn.lock' ? ' ' : ' -- ';
  if (p.framework === 'vite' && /vite build[^&|;]*$/.test(p.script)) return `${run}${dash}--base=${path}`;
  if (p.framework === 'angular' && /ng build[^&|;]*$/.test(p.script)) return `${run}${dash}--base-href=${path}`;
  return run;
}

/** Secrets that the pipeline of this project reads */
export const SECRETS = {
  frontend: ['FTP_SERVER', 'FTP_USERNAME', 'FTP_PASSWORD', 'DEPLOY_KEY', 'BUILD_ENV'],
  backend: ['FTP_SERVER', 'FTP_USERNAME', 'FTP_PASSWORD', 'DEPLOY_KEY', 'DB_HOST', 'DB_DATABASE', 'DB_USERNAME', 'DB_PASSWORD', 'APP_ENV_FILE'],
};

export function makeWorkflow(p, { siteUrl, frontendUrl, ftpDir, migrate, backendUrl = '', replace = [] }) {
  const site = new URL(siteUrl);
  const base = site.pathname.replace(/\/+$/, '');
  const paths = q(JSON.stringify({
    framework: p.framework ?? 'other', base, oldBase: p.oldBase ?? '', backend: backendUrl, build: !!p.build,
    replace: [...replace, ...(p.sites ?? []).map((s) => [s, siteUrl])], hosts: p.hosts ?? [], host: site.hostname,
  }));
  const steps = [`      - name: Get the code\n        uses: ${ACTIONS.checkout}`];
  const server = { FTP_SERVER: secret('FTP_SERVER'), DEPLOY_KEY: secret('DEPLOY_KEY') };
  steps.push(step('Connect to the server', `${SH} connect`, {
    id: 'server',
    env: Object.fromEntries(SECRETS[p.kind].filter((s) => s !== 'BUILD_ENV').map((s) => [s, secret(s)])),
  }));

  if (p.build || p.npmBuild) {
    const cache = p.lock ? `\n          cache: ${p.lock === 'yarn.lock' ? 'yarn' : 'npm'}\n          cache-dependency-path: ${p.lock}` : '';
    steps.push(`      - name: Set up Node.js\n        uses: ${ACTIONS.node}\n        with:\n          node-version: ${q(p.node ?? '22')}${p.lock === 'pnpm-lock.yaml' ? '' : cache}`);
    steps.push(step('Install packages', `${SH} run ${SH} packages`));
  }
  if (p.build) {
    const env = { BUILD_COMMAND: q(buildCommand(p, siteUrl)), BUILD_ENV: secret('BUILD_ENV'), CI: '"false"', PATHS: paths };
    if (p.framework === 'cra' && base) env.PUBLIC_URL = q(base);
    if (p.framework === 'nuxt' && base) env.NUXT_APP_BASE_URL = q(`${base}/`);
    steps.push(step('Build', `|\n          printf '%s' "$BUILD_ENV" > .env.production.local\n          ${SH} run ${SH} build`, { env }));
  }
  if (p.npmBuild) steps.push(step('Build', `${SH} run ${SH} build`, { env: { BUILD_COMMAND: q(p.lock === 'yarn.lock' ? 'yarn run build' : p.lock === 'pnpm-lock.yaml' ? 'pnpm run build' : 'npm run build') } }));
  if (p.composer) {
    steps.push(`      - name: Set up PHP\n        uses: ${ACTIONS.php}\n        with:\n          php-version: \${{ steps.server.outputs.php }}\n          coverage: none\n          tools: composer:v2`);
    steps.push(`      - name: Remember PHP packages\n        uses: ${ACTIONS.cache}\n        with:\n          path: ~/.cache/composer/files\n          key: composer-\${{ hashFiles('composer.lock', 'composer.json') }}\n          restore-keys: composer-`);
    steps.push(step('Install PHP packages', `${SH} run composer install --no-dev --no-scripts --no-interaction --no-progress --prefer-dist --optimize-autoloader --ignore-platform-req=ext-*`));
  }
  const pack = { OUTPUT_DIRS: q(p.outputs?.join(' ') ?? '.'), PATHS: paths };
  steps.push(step('Make the package', `${SH} package`, { env: p.kind === 'frontend' ? pack : {} }));
  steps.push(step('Upload to the server', `${SH} upload`, { env: server }));
  steps.push(step('Install on the server', `${SH} install`, { env: server, when: "steps.server.outputs.blocked != 'true'" }));
  steps.push(step('Finish from the browser', `${SH} browser`, { env: server, when: "steps.server.outputs.blocked == 'true'" }));
  steps.push(step('Check the website', `${SH} check`, { env: server }));
  steps.push(step('Clean up', `${SH} clean`, { env: server, when: 'always()' }));

  const env = { APP_TYPE: p.type, SITE_URL: siteUrl, FTP_DIR: ftpDir };
  if (p.kind === 'backend') Object.assign(env, { FRONTEND_URL: frontendUrl, RUN_MIGRATIONS: migrate ? 'true' : 'false', PHP_MIN: p.phpMin, PHP_DEFAULT: p.phpDefault });
  return `# Made by cPanel Auto Deploy. Every push to main puts the project on the server.
name: Deploy to cPanel

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: deploy
  cancel-in-progress: false

env:
${Object.entries(env).map(([k, v]) => `  ${k}: ${q(v)}`).join('\n')}

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 25
    steps:
${steps.join('\n\n')}
`;
}
