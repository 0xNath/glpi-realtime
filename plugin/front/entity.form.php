<?php

/**
 * Saves an entity's shared reading mode (Administration > Entities > Realtime). GLPI
 * checked the CSRF token (form) or the request's origin; this checks the right to update
 * entities and access to this one.
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\EntityTab;
use GlpiPlugin\Realtime\SharedRead;

Session::checkRight('entity', UPDATE);

$entities_id = (int) ($_POST['entities_id'] ?? -1);
$mode = (int) ($_POST['unread_mode'] ?? SharedRead::INHERIT);
if ($entities_id < 0 || !Session::haveAccessToEntity($entities_id) || !array_key_exists($mode, EntityTab::choices($entities_id))) {
    Session::addMessageAfterRedirect(htmlescape(__('This setting cannot be saved for this entity.', 'realtime')), false, ERROR);
    Html::back();
}
SharedRead::store($entities_id, $mode);
Session::addMessageAfterRedirect(htmlescape(__('Shared reading saved.', 'realtime')));
Html::back();
