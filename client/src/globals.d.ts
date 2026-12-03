/**
 * External browser and GLPI globals accessed by the realtime client.
 * Kept minimal to the exact properties and methods the client uses.
 */

interface GlpiConfig {
  root_doc?: string;
}

interface GlpiJQueryCollection {
  [index: number]: Element | undefined;
  after(content: GlpiJQueryCollection): GlpiJQueryCollection;
  before(content: GlpiJQueryCollection): GlpiJQueryCollection;
  prepend(content: GlpiJQueryCollection): GlpiJQueryCollection;
  filter(selector: string): GlpiJQueryCollection;
  trigger?(event: string): GlpiJQueryCollection;
}

interface GlpiJQuery {
  (selector: Node | Node[] | null): GlpiJQueryCollection;
  parseHTML(data: string, context?: Document, keepScripts?: boolean): Node[] | null;
  ajax(settings: { url: string; type?: string; data?: Record<string, unknown> }): PromiseLike<unknown>;
}

interface BootstrapPopperConfig {
  modifiers?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

interface BootstrapPopoverOptions {
  html?: boolean;
  sanitize?: boolean;
  content?: string;
  trigger?: string;
  placement?: string;
  container?: string;
  customClass?: string;
  popperConfig?: (config: BootstrapPopperConfig) => BootstrapPopperConfig;
}

interface BootstrapPopoverInstance {
  tip?: Element | null;
  show(): void;
  hide(): void;
  dispose?(): void;
}

interface BootstrapPopoverConstructor {
  new (el: Element, options?: BootstrapPopoverOptions): BootstrapPopoverInstance;
  getInstance?(el: Element): BootstrapPopoverInstance | null;
}

interface BootstrapCollapseInstance {
  show?(): void;
}

interface BootstrapCollapseConstructor {
  getOrCreateInstance?(el: Element, options?: { toggle?: boolean }): BootstrapCollapseInstance | null;
}

interface BootstrapGlobal {
  Popover?: BootstrapPopoverConstructor;
  Collapse?: BootstrapCollapseConstructor;
}

interface TinyMceEditor {
  initialized?: boolean;
  getContent(): string;
  setContent(html: string): void;
  on(events: string, fn: () => void): void;
}

interface TinyMceGlobal {
  get?(id: string): TinyMceEditor | null | undefined;
}

declare var CFG_GLPI: GlpiConfig | undefined;
declare var jQuery: GlpiJQuery | undefined;
declare var bootstrap: BootstrapGlobal | undefined;
declare var tinymce: TinyMceGlobal | undefined;

interface Window {
  CFG_GLPI?: GlpiConfig;
  jQuery?: GlpiJQuery;
  bootstrap?: BootstrapGlobal;
  tinymce?: TinyMceGlobal;
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  Notification?: typeof Notification;
}
