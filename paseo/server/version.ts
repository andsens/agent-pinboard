/**
 * The release this copy of the plugin belongs to, as its tag `v<version>`, or null. The release workflow writes the
 * tag here in the commit it tags, which the stable branch then points at. A Git install with a version downloads the
 * core of that release; a checkout never does.
 */
export const VERSION: string | null = "v0.2.0";
