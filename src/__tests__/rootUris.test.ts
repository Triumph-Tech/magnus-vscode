import { describe, expect, it } from "vitest";
import {
    isAISkillsCollectionNodeUri,
    isAppleTvAppNodeUri,
    isLavaApplicationNodeUri,
    isMobileAppNodeUri,
    isPersistedDatasetsCollectionNodeUri,
    isShortcodesCollectionNodeUri,
    isThemeNodeUri
} from "../core/rootUris";

describe("isMobileAppNodeUri", () => {
    it("matches the mobile-app root path", () => {
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/12")).toBe(true);
    });

    it("matches with a trailing slash", () => {
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/12/")).toBe(true);
    });

    it("matches with a query string", () => {
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/12?v=1")).toBe(true);
    });

    it("matches case-insensitively", () => {
        // Rock URIs are usually lowercase, but path matching should not be
        // sensitive to a stray uppercase segment.
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/MobileApps/App/12")).toBe(true);
    });

    it("rejects descendants under an app", () => {
        // Pages, blocks and settings folders inside an app are not app
        // roots. Only the whole app is.
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/12/page-settings/1679")).toBe(false);
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/page-settings/1679")).toBe(false);
    });

    it("rejects the mobile-apps group folder itself", () => {
        // The "Mobile Apps" group node has URI `/mobileapps` but no app id,
        // so it is a group, not an app root.
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps")).toBe(false);
    });

    it("rejects other Rock content types", () => {
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/contentchannels/12")).toBe(false);
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/pages/12")).toBe(false);
    });

    it("rejects null, undefined, and empty", () => {
        expect(isMobileAppNodeUri(null)).toBe(false);
        expect(isMobileAppNodeUri(undefined)).toBe(false);
        expect(isMobileAppNodeUri("")).toBe(false);
    });

    it("rejects URIs missing the numeric app id", () => {
        // `/mobileapps/app` (no id) isn't a real node we'd see, but
        // defensively shouldn't pass either.
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/")).toBe(false);
        expect(isMobileAppNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app")).toBe(false);
    });
});

describe("isAISkillsCollectionNodeUri", () => {
    it("matches the AI Skills collection root", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills/")).toBe(true);
    });

    it("matches without a trailing slash", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills")).toBe(true);
    });

    it("matches with a query string", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills?v=1")).toBe(true);
    });

    it("matches case-insensitively", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/AISkills/")).toBe(true);
    });

    it("rejects per-skill descendants", () => {
        // Individual skills are not roots on their own. Only the whole
        // collection is.
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills/skill/42")).toBe(false);
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills/skill/42/")).toBe(false);
    });

    it("rejects per-tool URIs", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/FileContent/aiskills/tool-prompt/123/Prompt.lava")).toBe(false);
    });

    it("rejects other Rock content types", () => {
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/")).toBe(false);
        expect(isAISkillsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/lavaapplication/")).toBe(false);
    });

    it("rejects null, undefined, and empty", () => {
        expect(isAISkillsCollectionNodeUri(null)).toBe(false);
        expect(isAISkillsCollectionNodeUri(undefined)).toBe(false);
        expect(isAISkillsCollectionNodeUri("")).toBe(false);
    });
});

describe("isPersistedDatasetsCollectionNodeUri", () => {
    it("matches the Persisted Datasets collection root", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets/")).toBe(true);
    });

    it("matches without a trailing slash", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets")).toBe(true);
    });

    it("matches with a query string", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets?v=1")).toBe(true);
    });

    it("matches case-insensitively", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/PersistedDatasets/")).toBe(true);
    });

    it("rejects per-dataset descendants", () => {
        // Individual datasets are not roots on their own. Only the whole
        // collection is.
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets/dataset/42")).toBe(false);
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets/dataset/42/")).toBe(false);
    });

    it("rejects per-file URIs", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/FileContent/persisteddatasets/dataset/42/BuildScript.lava")).toBe(false);
    });

    it("rejects other Rock content types", () => {
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills/")).toBe(false);
        expect(isPersistedDatasetsCollectionNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/")).toBe(false);
    });

    it("rejects null, undefined, and empty", () => {
        expect(isPersistedDatasetsCollectionNodeUri(null)).toBe(false);
        expect(isPersistedDatasetsCollectionNodeUri(undefined)).toBe(false);
        expect(isPersistedDatasetsCollectionNodeUri("")).toBe(false);
    });
});

describe("isThemeNodeUri", () => {
    it("matches a theme root", () => {
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/theme/Stark")).toBe(true);
    });

    it("matches with a trailing slash", () => {
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/theme/Stark/")).toBe(true);
    });

    it("matches with a query string", () => {
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/theme/Stark?v=1")).toBe(true);
    });

    it("matches case-insensitively", () => {
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/Themes/Theme/Stark")).toBe(true);
    });

    it("matches URL-encoded theme names", () => {
        // Theme names can include spaces; the URI keeps them as %20.
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/theme/My%20Stark")).toBe(true);
    });

    it("rejects descendants inside a theme", () => {
        // Subfolders and files inside a theme are not roots on their own.
        // Only the theme directory itself is.
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/theme/Stark/Layouts")).toBe(false);
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/FileContent/themes/theme/Stark/Layouts/Site.Master.aspx")).toBe(false);
    });

    it("rejects the VFS root", () => {
        // The Themes VFS root lists themes but is not itself a theme root.
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes")).toBe(false);
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/themes/")).toBe(false);
    });

    it("rejects other Rock content types", () => {
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/12")).toBe(false);
        expect(isThemeNodeUri("/api/TriumphTech/Magnus/GetTreeItems/aiskills/")).toBe(false);
    });

    it("rejects null, undefined, and empty", () => {
        expect(isThemeNodeUri(null)).toBe(false);
        expect(isThemeNodeUri(undefined)).toBe(false);
        expect(isThemeNodeUri("")).toBe(false);
    });
});

describe("isShortcodesCollectionNodeUri", () => {
    it("accepts the collection root", () => {
        expect(isShortcodesCollectionNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/shortcodes"
        )).toBe(true);
        expect(isShortcodesCollectionNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/shortcodes/"
        )).toBe(true);
    });

    it("rejects an individual shortcode", () => {
        // Shortcodes are handled as a collection. Each one is only two files.
        expect(isShortcodesCollectionNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/shortcodes/shortcode/12"
        )).toBe(false);
    });

    it("rejects null and empty", () => {
        expect(isShortcodesCollectionNodeUri(null)).toBe(false);
        expect(isShortcodesCollectionNodeUri("")).toBe(false);
    });
});

describe("isLavaApplicationNodeUri", () => {
    it("accepts an application root", () => {
        // Note the doubled segment: the filesystem identifier and the path kind
        // are both "lavaapplication".
        expect(isLavaApplicationNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/lavaapplication/lavaapplication/7"
        )).toBe(true);
    });

    it("rejects the filesystem root", () => {
        expect(isLavaApplicationNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/lavaapplication"
        )).toBe(false);
    });

    it("rejects descendants of an application", () => {
        expect(isLavaApplicationNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/lavaapplication/application-blocks/7"
        )).toBe(false);
        expect(isLavaApplicationNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/lavaapplication/lavaapplication/7/settings"
        )).toBe(false);
    });
});

describe("isAppleTvAppNodeUri", () => {
    it("accepts an app root", () => {
        expect(isAppleTvAppNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/appletvapps/app/3"
        )).toBe(true);
    });

    it("rejects descendants", () => {
        expect(isAppleTvAppNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/appletvapps/app/3/page/9"
        )).toBe(false);
    });

    it("does not confuse itself with a mobile app", () => {
        expect(isAppleTvAppNodeUri(
            "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/3"
        )).toBe(false);
    });
});
