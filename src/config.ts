declare const __GLOBAL_BUILD__: boolean | undefined;

let baseUrl: string | undefined;

/** Where this very script comes from, for the build loaded via a `<script>` tag. */
const scriptUrl = typeof document !== 'undefined' && document.currentScript instanceof HTMLScriptElement
  ? document.currentScript.src
  : undefined;

export interface Configuration {
  /**
   * URL of a copy of the `dist/global` folder. It's guessed by default, but has
   * to be set when the library is bundled or concatenated with other scripts.
   */
  baseUrl?: string;
}

export function configure(options: Configuration): void {
  if (options.baseUrl !== undefined) {
    const root = typeof document !== 'undefined' ? document.baseURI : undefined;
    baseUrl = new URL(options.baseUrl.replace(/\/*$/, '/'), root).href;
  }
}

function base(): string {
  if (baseUrl) return baseUrl;
  if (typeof __GLOBAL_BUILD__ !== 'undefined' && __GLOBAL_BUILD__) {
    if (!scriptUrl) throw new Error('mat2: unable to guess the URL of the library, call configure({ baseUrl })');
    return new URL('.', scriptUrl).href;
  }
  return new URL('./global/', import.meta.url).href;
}

/** The PDF code is as large as everything else, so it's only loaded on demand. */
export const loadStructure = (): Promise<typeof import('./pdf/structure')> =>
  typeof __GLOBAL_BUILD__ !== 'undefined' && __GLOBAL_BUILD__
    ? import(/* webpackIgnore: true */ /* @vite-ignore */ `${base()}pdf-structure.js`)
    : import('./pdf/structure');

export const loadFlatten = (): Promise<typeof import('./pdf/flatten')> =>
  typeof __GLOBAL_BUILD__ !== 'undefined' && __GLOBAL_BUILD__
    ? import(/* webpackIgnore: true */ /* @vite-ignore */ `${base()}pdf-flatten.js`)
    : import('./pdf/flatten');

export const pdfAssetsUrl = (): string => `${base()}pdfjs/`;
