<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonGLPI;
use Entity;
use Html;
use Session;

/** Administration > Entities > an entity > "Realtime": its shared reading mode. */
final class EntityTab extends CommonGLPI
{
    // No $rightname: GLPI 12 types it (string), GLPI 11 does not, and a redeclaration fits
    // only one of them (a compile error, which no try catches). Rights are checked below.

    public static function getTypeName($nb = 0): string
    {
        return __('Realtime', 'realtime');
    }

    public function getTabNameForItem(CommonGLPI $item, $withtemplate = 0): string
    {
        return $item instanceof Entity && Session::haveRight('entity', READ) ? self::getTypeName() : '';
    }

    public static function displayTabContentForItem(CommonGLPI $item, $tabnum = 1, $withtemplate = 0): bool
    {
        if (!$item instanceof Entity) {
            return false;
        }
        self::show((int) $item->getID());
        return true;
    }

    /** @return array<int, string> */
    public static function choices(int $entities_id): array
    {
        $out = [];
        if ($entities_id !== 0) {
            $out[SharedRead::INHERIT] = __('Inherited from the parent entity', 'realtime');
        }
        $out[SharedRead::USER] = __("Each user's choice (their preference)", 'realtime');
        $out[SharedRead::SHARED] = __('Shared: what a technician reads is read for the others', 'realtime');
        $out[SharedRead::PERSONAL] = __('Per user: everyone reads for themselves', 'realtime');
        return $out;
    }

    private static function show(int $entities_id): void
    {
        global $CFG_GLPI;
        $stored = SharedRead::stored($entities_id);
        $effective = SharedRead::modeOf($entities_id);
        $choices = self::choices($entities_id);
        $canEdit = Session::haveRight('entity', UPDATE) && Session::haveAccessToEntity($entities_id);

        echo '<form method="post" action="' . htmlescape($CFG_GLPI['root_doc'] . '/plugins/realtime/front/entity.form.php') . '" class="card m-2">';
        echo '<div class="card-body">';
        echo '<h3 class="card-title">' . htmlescape(__('Shared reading of notifications', 'realtime')) . '</h3>';
        echo '<p class="text-muted">' . htmlescape(__('For tickets, changes and problems of this entity. Never shared: mentions, approvals and planning reminders addressed to one person, notifications of self-service users, and what is new in a timeline since one\'s last visit.', 'realtime')) . '</p>';
        echo '<label class="form-label" for="glpi-rt-unread-mode">' . htmlescape(__('Mode', 'realtime')) . '</label>';
        echo '<select class="form-select" id="glpi-rt-unread-mode" name="unread_mode"' . ($canEdit ? '' : ' disabled') . '>';
        foreach ($choices as $value => $label) {
            echo '<option value="' . (int) $value . '"' . ($value === $stored ? ' selected' : '') . '>' . htmlescape($label) . '</option>';
        }
        echo '</select>';
        if ($stored === SharedRead::INHERIT) {
            echo '<div class="form-text" data-testid="glpi-rt-unread-effective">' . htmlescape(sprintf(__('Currently: %s', 'realtime'), self::choices(0)[$effective] ?? '')) . '</div>';
        }
        echo Html::hidden('entities_id', ['value' => $entities_id]);
        if ($canEdit) {
            echo '<button type="submit" name="save" value="1" class="btn btn-primary mt-3">' . htmlescape(_x('button', 'Save')) . '</button>';
        }
        echo '</div>';
        Html::closeForm();
    }
}
