<?php
/**
 * cPanel Auto Deploy - server part. Uploaded by the pipeline for one deployment and deleted afterwards.
 * Unpacks the release, writes .env / .htaccess / index.php, creates the database tables and tidies up.
 * Needs the secret key of the repository (sent by POST); without it, it does nothing.
 */
error_reporting(E_ALL);
ini_set('display_errors', '0');
@set_time_limit(300);
@ignore_user_abort(true);
@ini_set('memory_limit', '512M');
header('Access-Control-Allow-Origin: *');   // the key is the protection; the app's page may finish the setup
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
ob_start();

$ID = basename(__FILE__, '.php');
$BASE = __DIR__;
$answered = false;

function reply($ok, $message, $extra = array())
{
    global $answered, $BASE, $ID;
    $answered = true;
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    $out = array_merge(array('cpd' => 1, 'ok' => $ok, 'message' => $message), $extra);
    if (!$ok || !empty($extra['done'])) {
        // the pipeline reads this file by FTP when the host does not let GitHub open the script
        @file_put_contents("$BASE/$ID.result.json", json_encode(array('ok' => $ok, 'message' => $message)));
    }
    echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    exit;
}

register_shutdown_function(function () {
    global $answered;
    $e = error_get_last();
    if (!$answered) {
        reply(false, 'The server stopped with an error: ' . ($e ? $e['message'] . ' (' . basename($e['file']) . ':' . $e['line'] . ')' : 'no details'));
    }
});

$CFG = is_file("$BASE/$ID.cfg.php") ? include "$BASE/$ID.cfg.php" : null;
if (!is_array($CFG) || empty($CFG['key']) || !hash_equals((string) $CFG['key'], (string) (isset($_POST['key']) ? $_POST['key'] : ''))) {
    $answered = true;
    http_response_code(404);
    exit;
}
$TYPE = $CFG['type'];                       // static | laravel | php
$ZIP = "$BASE/$ID.zip";
$MANIFEST = "$BASE/.cpd-manifest.json";
$action = isset($_POST['action']) ? $_POST['action'] : '';

/** Files written here by configure(), never straight from the zip */
function isOurs($name)
{
    global $TYPE;
    return $name === '.htaccess' || $name === '.env' || ($TYPE === 'laravel' && $name === 'index.php');
}

function backupFile($name)
{
    global $BASE, $ID;
    $dir = "$BASE/cpd-backup-" . substr($ID, 4);
    $to = "$dir/$name";
    if (!is_dir(dirname($to))) {
        @mkdir(dirname($to), 0755, true);
        @file_put_contents("$dir/.htaccess", "Require all denied\n");
    }
    @copy("$BASE/$name", $to);
}

function openZip()
{
    global $ZIP;
    if (!class_exists('ZipArchive')) {
        reply(false, 'The PHP "zip" extension is off. Turn it on in cPanel > Select PHP Version > Extensions, then try again.');
    }
    $z = new ZipArchive();
    if (!is_file($ZIP) || $z->open($ZIP) !== true) {
        reply(false, 'The uploaded package could not be opened. Please try again (is the disk full?).');
    }
    return $z;
}

function envQuote($v)
{
    $v = (string) $v;
    if ($v === '' || preg_match('/^[A-Za-z0-9_.:\/@+=-]+$/', $v)) {
        return $v;
    }
    return strpos($v, "'") === false ? "'$v'" : '"' . addcslashes($v, "\\\"$") . '"';
}

function envGet($text, $key)
{
    return preg_match('/^[ \t]*(?:export[ \t]+)?' . preg_quote($key, '/') . '[ \t]*=[ \t]*(.*)$/m', $text, $m) ? trim($m[1], " \t\r\"'") : null;
}

function envSet($text, $key, $value)
{
    $line = $key . '=' . envQuote($value);
    $re = '/^[ \t]*(?:export[ \t]+)?' . preg_quote($key, '/') . '[ \t]*=.*$/m';
    if (preg_match($re, $text)) {
        return preg_replace_callback($re, function () use ($line) { return $line; }, $text);
    }
    $re = '/^[ \t]*#[ \t]*' . preg_quote($key, '/') . '[ \t]*=.*$/m';      // "# DB_HOST=..." in .env.example
    if (preg_match($re, $text)) {
        return preg_replace_callback($re, function () use ($line) { return $line; }, $text, 1);
    }
    return rtrim($text) . "\n" . $line . "\n";
}

function writeEnv()
{
    global $BASE, $CFG, $TYPE;
    $file = "$BASE/.env";
    $given = isset($CFG['envfile']) ? (string) $CFG['envfile'] : '';
    $first = !is_file($file);
    if ($first) {
        $text = $given !== '' ? $given : (is_file("$BASE/.env.example") ? file_get_contents("$BASE/.env.example") : '');
    } else {
        // settings already on the server stay; only new ones are added
        $text = file_get_contents($file);
        foreach (preg_split('/\r?\n/', $given) as $l) {
            if (preg_match('/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/', $l, $m) && envGet($text, $m[1]) === null) {
                $text = rtrim($text) . "\n" . $l . "\n";
            }
        }
    }
    $text = str_replace("\r\n", "\n", $text);
    $set = array();
    if ($TYPE === 'laravel') {
        $set = array('APP_ENV' => 'production', 'APP_DEBUG' => 'false', 'DB_CONNECTION' => 'mysql');
        if (!envGet($text, 'APP_KEY')) {
            $set['APP_KEY'] = 'base64:' . base64_encode(random_bytes(32));
        }
        if ($first) {
            // shared hosting has no queue worker and no redis
            if (in_array(envGet($text, 'QUEUE_CONNECTION'), array('database', 'redis'), true)) $set['QUEUE_CONNECTION'] = 'sync';
            foreach (array('CACHE_STORE', 'CACHE_DRIVER', 'SESSION_DRIVER') as $k) {
                if (envGet($text, $k) === 'redis') $set[$k] = 'file';
            }
            if (in_array(envGet($text, 'SESSION_DOMAIN'), array('localhost', '127.0.0.1'), true)) $set['SESSION_DOMAIN'] = 'null';
        }
        if (envGet($text, 'SANCTUM_STATEFUL_DOMAINS') !== null) {
            $set['SANCTUM_STATEFUL_DOMAINS'] = parse_url($CFG['frontend'], PHP_URL_HOST);
        }
    }
    $set['APP_URL'] = $CFG['url'];
    $set['FRONTEND_URL'] = $CFG['frontend'];
    $set['DB_HOST'] = $CFG['db']['host'];
    $set['DB_PORT'] = $CFG['db']['port'];
    $set['DB_DATABASE'] = $CFG['db']['name'];
    $set['DB_USERNAME'] = $CFG['db']['user'];
    $set['DB_PASSWORD'] = $CFG['db']['password'];
    if (envGet($text, 'DB_URL')) $set['DB_URL'] = '';
    foreach ($set as $k => $v) {
        $text = envSet($text, $k, $v);
    }
    if (@file_put_contents($file, $text) === false) {
        reply(false, 'The .env file could not be written. Check the permissions of the backend folder.');
    }
    @chmod($file, 0600);
}

/** Our rules go in a marked block on top; rules that were already in the file (cPanel's PHP version ...) stay */
function writeHtaccess($rules)
{
    global $BASE;
    $file = "$BASE/.htaccess";
    $old = is_file($file) ? file_get_contents($file) : '';
    $old = preg_replace('/# BEGIN cpanel-auto-deploy.*?# END cpanel-auto-deploy\s*/s', '', $old);
    $text = "# BEGIN cpanel-auto-deploy (rewritten on every deploy)\n" . trim($rules) . "\n# END cpanel-auto-deploy\n" . ($old !== '' ? "\n" . ltrim($old) : '');
    if (@file_put_contents($file, $text) === false) {
        reply(false, 'The .htaccess file could not be written. Check the permissions of the folder.');
    }
}

function laravelRules()
{
    global $BASE;
    return <<<HT
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteCond %{HTTP:Authorization} .
RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]
RewriteRule ^(index|cpd-[a-f0-9]+)\\.php$ - [L]
RewriteRule (^|/)\\.(?!well-known) - [F]
# only files inside public/ can be opened; everything else goes to Laravel
RewriteCond "$BASE/public/$1" -f
RewriteRule ^(.+)$ public/$1 [L]
RewriteRule ^ index.php [L]
</IfModule>
HT;
}

function staticRules()
{
    global $CFG;
    $path = rtrim((string) parse_url($CFG['url'], PHP_URL_PATH), '/') . '/';
    return <<<HT
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteBase $path
RewriteRule ^index\\.html$ - [L]
RewriteRule (^|/)\\.(?!well-known) - [F]
# pages inside the app (React Router ...) also open when refreshed
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule . index.html [L]
</IfModule>
<IfModule mod_headers.c>
<FilesMatch "\\.html$">
Header set Cache-Control "no-cache"
</FilesMatch>
</IfModule>
HT;
}

switch ($action) {
    case 'probe':
        if (!is_writable($BASE)) {
            reply(false, 'The website cannot write in this folder. Check its permissions in cPanel > File Manager (755).');
        }
        reply(true, 'Connected', array('php' => PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION, 'zip' => class_exists('ZipArchive')));

    case 'unpack':
        $z = openZip();
        $total = $z->numFiles;
        $first = !is_file($MANIFEST);
        $end = microtime(true) + 12;       // short calls, so no host time limit is reached
        for ($i = max(0, (int) (isset($_POST['from']) ? $_POST['from'] : 0)); $i < $total && microtime(true) < $end; $i++) {
            $name = $z->getNameIndex($i);
            if ($name === false || isOurs($name)) {
                continue;
            }
            if ($TYPE === 'laravel' && strpos($name, 'storage/') === 0 && is_file("$BASE/$name")) {
                continue;                  // uploads and logs of the live system stay
            }
            if ($first && is_file("$BASE/$name")) {
                backupFile($name);
            }
            if (!$z->extractTo($BASE, $name)) {
                reply(false, "Could not write \"$name\". Is the disk of your hosting full?");
            }
        }
        reply(true, 'Unpacked', array('next' => $i, 'total' => $total));

    case 'configure':
        $z = openZip();
        $first = !is_file($MANIFEST);
        foreach (array('.htaccess', 'index.php', '.env') as $f) {
            if ($first && is_file("$BASE/$f") && ($f !== 'index.php' || $TYPE === 'laravel')) backupFile($f);
        }
        $own = $z->getFromName('.htaccess');
        if ($TYPE === 'static') {
            if ($own !== false) {
                // the project's own rules, with the folder it is in now
                $path = rtrim((string) parse_url($CFG['url'], PHP_URL_PATH), '/') . '/';
                $own = preg_replace('/^([ \t]*RewriteBase[ \t]+)\S+/mi', '${1}' . $path, $own);
                $own = preg_replace('/([ \t])\/index\.html\b/', '${1}' . $path . 'index.html', $own);
            }
            writeHtaccess($own !== false ? $own : staticRules());
        } elseif ($TYPE === 'laravel') {
            writeEnv();
            foreach (array('storage/app/public', 'storage/framework/cache/data', 'storage/framework/sessions', 'storage/framework/views', 'storage/logs', 'bootstrap/cache') as $d) {
                if (!is_dir("$BASE/$d")) @mkdir("$BASE/$d", 0775, true);
            }
            foreach (glob("$BASE/bootstrap/cache/*.php") ?: array() as $f) @unlink($f);
            file_put_contents("$BASE/index.php", "<?php\n\n// Written by cpanel-auto-deploy: opens Laravel from this folder\nrequire __DIR__ . '/public/index.php';\n");
            writeHtaccess(laravelRules());
            if (!file_exists("$BASE/public/storage") && function_exists('symlink')) @symlink("$BASE/storage/app/public", "$BASE/public/storage");
        } else {
            writeEnv();
            writeHtaccess(($own !== false ? $own . "\n" : '') . "<FilesMatch \"^\\.\">\nRequire all denied\n</FilesMatch>");
        }
        if (function_exists('opcache_reset')) @opcache_reset();
        reply(true, 'Configured');

    case 'database':
        if ($TYPE === 'static') reply(true, 'No database');
        $db = $CFG['db'];
        if (!extension_loaded('pdo_mysql')) {
            reply(false, 'The PHP "pdo_mysql" extension is off. Turn it on in cPanel > Select PHP Version > Extensions, then try again.');
        }
        try {
            new PDO("mysql:host={$db['host']};port={$db['port']};dbname={$db['name']};charset=utf8mb4", $db['user'], $db['password'], array(PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 10));
        } catch (Exception $e) {
            $code = (int) $e->getCode();
            reply(false, 'The database did not accept the details: ' . ($code === 1045 ? 'wrong database username or password.'
                : ($code === 1044 ? 'the user is not added to this database (cPanel > MySQL Databases > Add User To Database > All Privileges).'
                : ($code === 1049 ? 'there is no database with this name (use the full name, like account_name).' : $e->getMessage()))));
        }
        if ($TYPE !== 'laravel' || empty($CFG['migrate'])) reply(true, 'Database connected');
        try {
            require "$BASE/vendor/autoload.php";
            $app = require "$BASE/bootstrap/app.php";
            $kernel = $app->make('Illuminate\Contracts\Console\Kernel');
            $code = $kernel->call('migrate', array('--force' => true));
            $out = trim($kernel->output());
            try { $kernel->call('view:clear'); } catch (Throwable $e) { }
            if ($code !== 0) reply(true, 'Database connected', array('warning' => 'The database tables were not all created: ' . substr($out, -600)));
            reply(true, 'Database ready', array('output' => substr($out, -1500)));
        } catch (Throwable $e) {
            reply(true, 'Database connected', array('warning' => 'The database tables were not all created: ' . substr($e->getMessage(), 0, 600)));
        }

    case 'finish':
        $z = openZip();
        $new = array();
        for ($i = 0; $i < $z->numFiles; $i++) $new[$z->getNameIndex($i)] = 1;
        $z->close();
        // files of the last deploy that are not in this one; nothing else is ever deleted
        $old = is_file($MANIFEST) ? json_decode(file_get_contents($MANIFEST), true) : array();
        foreach (is_array($old) ? $old : array() as $name) {
            if (!isset($new[$name]) && !isOurs($name) && strpos($name, 'storage/') !== 0 && strpos($name, '..') === false && is_file("$BASE/$name")) @unlink("$BASE/$name");
        }
        file_put_contents($MANIFEST, json_encode(array_keys($new), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        @unlink($ZIP);
        @unlink("$BASE/$ID.cfg.php");
        reply(true, 'Finished', array('done' => true));
}
reply(false, 'Unknown action');
