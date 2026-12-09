<?php

/**
 * Full-viewport 3D GLPI Tech Hub / Datacenter easter egg (central technicians only).
 * Loads the lazy-bundled `realtime-world.css` and `realtime-world.js` with zero inline
 * scripts or styles (100% CSP compliant).
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\WorldData;

Session::checkLoginUser();
Access::check();
if (Session::getCurrentInterface() !== 'central') {
    throw new \Glpi\Exception\Http\AccessDeniedHttpException('Central interface required');
}

$uid = (int) Session::getLoginUserID();
SessionToken::ensure($uid);
Grants::writeWorld();

$rootDoc = WorldData::rootDoc();
$rawLang = Session::getLanguage();
$lang = ($rawLang !== null && $rawLang !== '') ? $rawLang : 'en';

Html::header(__('GLPI Tech Hub', 'realtime'), '', 'helpdesk', 'ticket');
echo Html::css('/plugins/realtime/realtime-world.css', ['version' => PLUGIN_REALTIME_VERSION], false);
echo sprintf(
    '<div id="glpi-rt-world-root" data-api="%s" data-ws-path="%s" data-lang="%s" data-back-url="%s"></div>',
    htmlescape($rootDoc . '/plugins/realtime/ajax/world.php'),
    htmlescape(Settings::get('ws_path')),
    htmlescape($lang),
    htmlescape($rootDoc . '/front/central.php')
);
echo Html::script('/plugins/realtime/realtime-world.js', ['version' => PLUGIN_REALTIME_VERSION, 'type' => 'text/javascript'], false);
Html::footer();
