<?php

/** GLPI's plugin hook names (double), for bootstrap.php. */

declare(strict_types=1);

namespace Glpi\Plugin;

final class Hooks
{
    public const ADD_CSS         = 'add_css';
    public const ADD_JAVASCRIPT  = 'add_javascript';
    public const ADD_HEADER_TAG  = 'add_header_tag';
    public const SECURED_CONFIGS = 'secured_configs';
    public const POST_INIT       = 'post_init';
    public const CHANGE_PROFILE  = 'change_profile';
    public const CHANGE_ENTITY   = 'change_entity';
    public const POST_ITEM_FORM  = 'post_item_form';
    public const PRE_ITEM_ADD    = 'pre_item_add';
    public const PRE_ITEM_UPDATE = 'pre_item_update';
    public const PRE_ITEM_DELETE = 'pre_item_delete';
    public const PRE_ITEM_PURGE  = 'pre_item_purge';
    public const CONFIG_PAGE     = 'config_page';
}
