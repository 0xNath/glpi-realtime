<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonGLPI;
use Html;
use Profile;
use Session;

/**
 * Administration > Profiles > a profile > "Realtime": whether its users have the plugin
 * (Access). Saved by GLPI's own profile form, like every right.
 */
final class ProfileTab extends CommonGLPI
{
    // No $rightname: see EntityTab.

    public static function getTypeName($nb = 0): string
    {
        return __('Realtime', 'realtime');
    }

    public function getTabNameForItem(CommonGLPI $item, $withtemplate = 0): string
    {
        return $item instanceof Profile && Session::haveRight('profile', READ) ? self::getTypeName() : '';
    }

    public static function displayTabContentForItem(CommonGLPI $item, $tabnum = 1, $withtemplate = 0): bool
    {
        if (!$item instanceof Profile) {
            return false;
        }
        $canEdit = Session::haveRight('profile', UPDATE);
        $profile = new Profile();
        $profile->getFromDB((int) $item->getID());

        echo '<form method="post" action="' . htmlescape(Profile::getFormURL()) . '" class="m-2" data-testid="glpi-rt-profile">';
        echo '<p class="text-muted">' . htmlescape(__('Presence, live updates, single editor of forms, drafts and the notification bell. Without this right, GLPI behaves for the users of this profile as without the plugin; what they do still reaches the others.', 'realtime')) . '</p>';
        $profile->displayRightsChoiceMatrix([[
            'itemtype' => self::class,
            'label'    => __('Realtime', 'realtime'),
            'field'    => Access::RIGHT,
            'rights'   => [Access::USE => __('Use', 'realtime')],
        ]], [
            'canedit'       => $canEdit,
            'default_class' => 'tab_bg_2',
            'title'         => __('Realtime', 'realtime'),
        ]);
        if ($canEdit) {
            echo Html::hidden('id', ['value' => (int) $item->getID()]);
            echo '<button type="submit" name="update" value="1" class="btn btn-primary mt-3">' . htmlescape(_x('button', 'Save')) . '</button>';
        }
        Html::closeForm();
        return true;
    }
}
