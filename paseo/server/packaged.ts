/**
 * Whether this copy of the plugin is a package. False in a checkout, where the plugin runs as the dev plugin: it
 * starts the core from the checkout with `serve --dev web`. The Nix package of the plugin replaces this file.
 */
export const PACKAGED = false;
