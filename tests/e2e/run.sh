#!/usr/bin/env bash
# Deploys a new Vite app and a new Laravel app to a local FTP + PHP server with the generated pipelines.
# Needs: php, composer, node, MySQL (root/root, database "cpd"), and pip packages pyftpdlib pyopenssl pyyaml.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; W="$(mktemp -d)"; cd "$W"
trap 'kill $(jobs -p) 2> /dev/null' EXIT
mkdir -p home/public_html
openssl req -x509 -newkey rsa:2048 -nodes -keyout k.pem -out c.pem -days 2 -subj /CN=other.host 2> /dev/null; cat k.pem c.pem > both.pem
python3 "$HERE/ftp.py" 2199 home > ftp.log 2>&1 &
PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:8099 -t home/public_html > php.log 2>&1 &
composer create-project --no-interaction --quiet laravel/laravel be-src & a=$!
(npm create vite@latest fe-src -- --template react --no-interactive && cd fe-src && npm install --package-lock-only --silent) & b=$!
wait $a; wait $b
echo 'VITE_API_URL=http://localhost:8000/api' > fe-src/.env
echo 'console.log(import.meta.env.VITE_API_URL, "http://127.0.0.1:8000/api/ping")' >> fe-src/src/main.jsx
node "$HERE/make_project.mjs" frontend fe-src http://127.0.0.1:8099/shop "" public_html/shop fe http://127.0.0.1:8099/backend
node "$HERE/make_project.mjs" backend be-src http://127.0.0.1:8099/backend http://127.0.0.1:8099/shop public_html/backend be x
python3 - <<'P'
import json
b={'FTP_SERVER':'ftp://localhost:2199/','FTP_USERNAME':'dep@x.lk','FTP_PASSWORD':'p"a\\s#s $1'}
env='\n'.join(f'{k}={v}' for k,v in json.load(open('frontend.build.json')).items())
json.dump({**b,'DEPLOY_KEY':'k'*64,'BUILD_ENV':env},open('fe.sec','w'))
json.dump({**b,'DEPLOY_KEY':'b'*64,'DB_HOST':'127.0.0.1','DB_DATABASE':'cpd','DB_USERNAME':'root','DB_PASSWORD':'root','APP_ENV_FILE':'APP_NAME="Self test"\n'},open('be.sec','w'))
P
for p in fe be; do python3 "$HERE/run_workflow.py" $p $p.sec; grep -q '"_end": "success"' $p.status; done
P=home/public_html
grep -q 'http://127.0.0.1:8099/backend/api/ping' $P/shop/assets/*.js
! grep -q 'localhost:8000\|127.0.0.1:8000' $P/shop/assets/*.js
grep -q "^APP_NAME=" $P/backend/.env
curl -sf http://127.0.0.1:8099/backend/index.php | grep -i laravel > /dev/null
! ls -A $P/shop $P/backend | grep -E '^cpd-[a-f0-9]+\.'
echo "SELF TEST PASSED"
