#!/usr/bin/env bash
# cPanel Auto Deploy - pipeline part (called by .github/workflows/deploy.yml).
#   packages  installs the npm packages        build    builds the project
#   package   makes release.zip
#   connect   checks the FTP login, uploads the server script and asks the server its PHP version
#   upload    uploads release.zip
#   install   unpacks and configures it on the server
#   browser   the host blocks GitHub: waits until the cPanel Auto Deploy page has done "install"
#   check     opens the website once
#   clean     removes the temporary files from the server
#   run ...   runs a command and shows its last lines as the error when it fails
set -uo pipefail

TMP="${RUNNER_TEMP:-/tmp}/cpd"
mkdir -p "$TMP" && chmod 700 "$TMP"
HERE="$(cd "$(dirname "$0")" && pwd)"

annotate() { # level, text
  printf '::%s title=cpanel-auto-deploy::%s\n' "$1" "$(printf '%s' "$2" | tr -d '\r' | sed -e 's/\x1b\[[0-9;]*[A-Za-z]//g' -e 's/%/%25/g' | awk 'NR>1{printf "%%0A"}{printf "%s",$0}')"
}
fail() { annotate error "$1"; exit 1; }
out() { echo "$1=$2" >> "${GITHUB_OUTPUT:-/dev/null}"; }

if [ "${1:-}" = run ]; then
  shift
  "$@" 2>&1 | tee "$TMP/run.log"
  code=${PIPESTATUS[0]}
  [ "$code" = 0 ] || annotate error "\"$*\" failed:
$(grep -vE '^\s*$' "$TMP/run.log" | tail -n 14 | cut -c1-300)"
  exit "$code"
fi

install_packages() {
  if [ -f pnpm-lock.yaml ]; then npm install -g pnpm@"${PNPM_VERSION:-9}" --silent && pnpm install --no-frozen-lockfile
  elif [ -f yarn.lock ]; then (command -v yarn > /dev/null || npm install -g yarn --silent) && yarn install
  elif [ -f package-lock.json ] && npm ci --no-audit --no-fund; then :
  else npm install --no-audit --no-fund || npm install --no-audit --no-fund --legacy-peer-deps
  fi
}

case "${1:-}" in
packages) install_packages; exit $? ;;
build)
  bash -c "$BUILD_COMMAND" 2>&1 | tee "$TMP/build.log"
  code=${PIPESTATUS[0]}
  # a lock file made on Windows/macOS can miss the Linux files of rollup, lightningcss ... (npm bug 4828)
  if [ "$code" != 0 ] && grep -qE 'rollup-linux|lightningcss\.linux|oxide-linux|@esbuild/linux|native binding|npm/cli/issues/4828' "$TMP/build.log"; then
    echo "The lock file has no Linux packages. Installing again without it..."
    rm -rf node_modules package-lock.json
    npm install --no-audit --no-fund || npm install --no-audit --no-fund --legacy-peer-deps || exit 1
    bash -c "$BUILD_COMMAND"; code=$?
  fi
  exit "$code"
  ;;
package)
  rm -f release.zip
  if [ "$APP_TYPE" = static ]; then
    dir=""
    for d in $OUTPUT_DIRS; do [ -f "$d/index.html" ] && { dir="$d"; break; }; done
    [ -n "$dir" ] || fail "The build worked, but no index.html was found in: $OUTPUT_DIRS"
    # addresses written in the code, "from to" on every line
    while read -r from to; do
      [ -n "$from" ] || continue
      echo "Changing $from to $to"
      find "$dir" -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.html' -o -name '*.css' -o -name '*.json' \) -not -path '*/node_modules/*' -not -path './.git*' -print0 |
        FROM="$from" TO="$to" xargs -0 perl -pi -e 's/\Q$ENV{FROM}\E(?![0-9A-Za-z.-])/$ENV{TO}/g'
    done <<< "${REPLACE_URLS:-}"
    root="$PWD"; cd "$dir"
    zip -qrD "$root/release.zip" . -x '.git/*' '.github/*' '.gitignore' 'node_modules/*' '*.map' 'release.zip' || fail "The package could not be made."
  else
    zip -qrD release.zip . -x '.git/*' '.github/*' 'node_modules/*' '*/node_modules/*' 'tests/*' '.env' 'release.zip' 'storage/logs/*' 'storage/framework/*' 'bootstrap/cache/*.php' 'public/hot' || fail "The package could not be made."
  fi
  exit 0
  ;;
esac

[ -n "${DEPLOY_KEY:-}" ] || fail "The secret DEPLOY_KEY is missing in this repository. Run the cPanel Auto Deploy page again."
ID="cpd-$(printf '%s' "$DEPLOY_KEY" | openssl dgst -sha256 | sed 's/.*= *//' | cut -c1-16)"
HOST="$(printf '%s' "${FTP_SERVER:-}" | tr -d '[:space:]' | sed -E 's#^[a-z]+://##; s#/.*$##')"
SITE="${SITE_URL%/}"

ftp() { curl -sS -K "$TMP/ftp.conf" --connect-timeout 20 "$@"; }
enc() { jq -rn --arg p "$1" '$p | split("/") | map(@uri) | join("/")'; }
remote() { printf 'ftp://%s/%s' "$HOST" "$(enc "$(cat "$TMP/remote")$1")"; }
put() { ftp --retry 3 --retry-delay 3 --retry-all-errors --ftp-create-dirs -T "$1" "$(remote "$2")"; }

# POST to the server script. 0 = answered (JSON in $TMP/answer), 2 = blocked, 3 = not found
call() {
  local action="$1"; shift
  local try code
  for try in 1 2 3; do
    code="$(curl -sS -k -L --post301 --post302 --post303 --connect-timeout 20 --max-time 330 -A 'Mozilla/5.0 (cpanel-auto-deploy)' \
      -o "$TMP/answer" -w '%{http_code}' --data-urlencode "key@$TMP/key" -d "action=$action" "$@" "$SITE/$ID.php" 2> "$TMP/curl.err")"
    if jq -e '.cpd == 1' "$TMP/answer" > /dev/null 2>&1; then return 0; fi
    echo "No answer from the server script (HTTP $code $(head -c 200 "$TMP/curl.err")), try $try"
    sleep 3
  done
  [ "$code" = 404 ] && return 3
  return 2
}
answer_ok() { [ "$(jq -r .ok "$TMP/answer")" = true ] || fail "$(jq -r .message "$TMP/answer")"; }

case "${1:-}" in
connect)
  [ -n "$HOST" ] || fail "The cPanel server name is empty."
  esc() { printf '%s' "$1" | sed 's/[\\"]/\\&/g'; }
  login() { (umask 077; printf 'user = "%s:%s"\n%s\n' "$(esc "$FTP_USERNAME")" "$(esc "$FTP_PASSWORD")" "$1" > "$TMP/ftp.conf"); ftp --list-only "ftp://$HOST/" > "$TMP/list" 2> "$TMP/ftp.err"; }
  login 'ssl-reqd'; code=$?
  if [ $code = 60 ] || [ $code = 51 ]; then   # encrypted, certificate made for another name (usual on shared hosting)
    login $'ssl-reqd\ninsecure'; code=$?
  fi
  if [ $code = 64 ]; then
    annotate warning "This server does not offer encrypted FTP, so plain FTP is used."
    login ''; code=$?
  fi
  case $code in
    0) ;;
    67) fail "The server refused the FTP username or password. Check them in cPanel > FTP Accounts (the username is often name@yourdomain.com)." ;;
    6) fail "The server \"$HOST\" was not found. Check the cPanel server name." ;;
    7|28) fail "The server \"$HOST\" does not answer on FTP. Check the server name, or ask your hosting company if FTP is allowed." ;;
    *) fail "The FTP connection failed: $(head -c 300 "$TMP/ftp.err")" ;;
  esac
  # some FTP accounts open in the home folder, others straight in public_html
  dir="${FTP_DIR#/}"; dir="${dir%/}"
  if ! tr -d '\r' < "$TMP/list" | sed 's#/$##' | grep -x 'public_html' > /dev/null; then
    dir="${dir#public_html}"; dir="${dir#/}"
  fi
  printf '%s' "${dir:+$dir/}" > "$TMP/remote"
  printf '%s' "$DEPLOY_KEY" > "$TMP/key"
  jq -n '{key: env.DEPLOY_KEY, type: env.APP_TYPE, url: (env.SITE_URL | rtrimstr("/")), frontend: (env.FRONTEND_URL // ""), migrate: (env.RUN_MIGRATIONS == "true"),
    envfile: (env.APP_ENV_FILE // ""), db: {host: (env.DB_HOST // "localhost"), port: "3306", name: (env.DB_DATABASE // ""), user: (env.DB_USERNAME // ""), password: (env.DB_PASSWORD // "")}}' > "$TMP/cfg.json" || fail "The settings could not be read."
  printf "<?php return json_decode(base64_decode('%s'), true);\n" "$(base64 < "$TMP/cfg.json" | tr -d '\n')" > "$TMP/cfg.php"
  put "$HERE/server.php" "$ID.php" && put "$TMP/cfg.php" "$ID.cfg.php" || fail "Uploading to the folder \"$FTP_DIR\" failed. Check the folder name and the permissions of the FTP account."
  ftp -Q "-*DELE $(cat "$TMP/remote")$ID.result.json" "ftp://$HOST/" > /dev/null 2>&1
  call probe; code=$?
  if [ $code = 3 ]; then
    fail "The files were uploaded to \"$FTP_DIR\", but $SITE does not open that folder. Check that the folder and the website link belong together."
  elif [ $code = 2 ]; then
    annotate warning "The hosting firewall does not let GitHub open the website, so the setup is finished from your browser. A push to GitHub alone cannot update it: use this page again, or ask your hosting company to let GitHub Actions open the website."
    out blocked true; out php "${PHP_DEFAULT:-8.3}"
  else
    answer_ok
    [ "$(jq -r .zip "$TMP/answer")" = true ] || fail 'The PHP "zip" extension is off. Turn it on in cPanel > Select PHP Version > Extensions, then try again.'
    php="$(jq -r .php "$TMP/answer")"
    echo "Server PHP version: $php"
    if [ -n "${PHP_MIN:-}" ] && [ "$(printf '%s\n%s\n' "$PHP_MIN" "$php" | sort -t. -k1,1n -k2,2n | head -1)" != "$PHP_MIN" ]; then
      fail "Your backend needs PHP $PHP_MIN or newer, but the server uses PHP $php. Change it in cPanel > Select PHP Version (or MultiPHP Manager), then try again."
    fi
    out blocked false; out php "$(jq -r .php "$TMP/answer")"
  fi
  ;;
upload)
  ls -lh release.zip
  put release.zip "$ID.zip" || fail "Uploading the package failed. Is there enough free disk space in your hosting account?"
  ;;
install)
  from=0
  while :; do
    call unpack -d "from=$from" || fail "The server stopped answering while unpacking. Please try again."
    answer_ok
    from="$(jq -r .next "$TMP/answer")"; total="$(jq -r .total "$TMP/answer")"
    echo "Unpacked $from of $total files"
    [ "$from" -ge "$total" ] && break
  done
  for step in configure database finish; do
    call "$step" || fail "The server stopped answering at \"$step\". Please try again."
    answer_ok
    jq -r '.message, (.output // empty)' "$TMP/answer"
    w="$(jq -r '.warning // empty' "$TMP/answer")"; [ -z "$w" ] || annotate warning "$w"
  done
  ;;
browser)
  echo "Waiting for the cPanel Auto Deploy page in your browser to finish the setup..."
  for _ in $(seq 1 60); do
    if ftp "$(remote "$ID.result.json")" -o "$TMP/result" 2> /dev/null && jq -e . "$TMP/result" > /dev/null 2>&1; then
      [ "$(jq -r .ok "$TMP/result")" = true ] || fail "$(jq -r .message "$TMP/result")"
      echo "Finished by the browser"; exit 0
    fi
    sleep 5
  done
  fail "The hosting firewall blocks GitHub. Keep the cPanel Auto Deploy page open while deploying, or ask your hosting company to allow it."
  ;;
check)
  code="$(curl -sS -k -L --max-time 40 -A 'Mozilla/5.0 (cpanel-auto-deploy)' -o "$TMP/page" -w '%{http_code}' "$SITE/" 2> /dev/null)"
  echo "$SITE/ -> HTTP $code"
  case "$code" in
    5*) annotate warning "The files are on the server, but $SITE/ answers with an error (HTTP $code). Details are in cPanel > Errors$([ "$APP_TYPE" = laravel ] && echo ' and in storage/logs/laravel.log')." ;;
    000) annotate warning "The files are on the server, but $SITE/ does not open yet. A new domain or its SSL certificate can need some time." ;;
  esac
  curl -sS --max-time 20 -o /dev/null "$SITE/" 2> /dev/null; c=$?
  case $c in 35|51|60) annotate warning "The SSL certificate of $SITE is not ready. Run AutoSSL in cPanel > SSL/TLS Status." ;; esac
  exit 0
  ;;
clean)
  [ -f "$TMP/remote" ] || exit 0
  r="$(cat "$TMP/remote")"
  ftp -Q "-*DELE $r$ID.zip" -Q "-*DELE $r$ID.cfg.php" -Q "-*DELE $r$ID.result.json" -Q "-*DELE $r$ID.php" "ftp://$HOST/" > /dev/null 2>&1
  rm -rf "$TMP"
  exit 0
  ;;
*) fail "Unknown command" ;;
esac
