import { describe, expect, it } from "vitest";
import {
    cloudUriForContentUrl, contentUrlForCloudUri, contentUrlForItem, fileNameForContentUrl, normalizeServer, resourcePathForItem
} from "../core/itemUris";

describe("normalizeServer", () => {
    it("keeps scheme and authority, lowercased", () => {
        expect(normalizeServer("HTTPS://Rock.Example.org/some/path")).toBe("https://rock.example.org");
        expect(normalizeServer("http://localhost:6229/")).toBe("http://localhost:6229");
        expect(normalizeServer("rock.example.org")).toBe("https://rock.example.org");
    });
});

describe("item addressing", () => {
    const item = "/api/TriumphTech/Magnus/mobileapps/1/pages/2/Content.xaml";

    it("drops the API prefix whatever its case", () => {
        expect(resourcePathForItem(item)).toBe("/mobileapps/1/pages/2/Content.xaml");
        expect(resourcePathForItem("/API/triumphtech/MAGNUS/x")).toBe("/x");
        expect(resourcePathForItem("/other/x")).toBe("/other/x");
    });

    it("builds the content URL on the item's own server", () => {
        expect(contentUrlForItem("https://Rock.example.org", item))
            .toBe("https://rock.example.org/api/TriumphTech/Magnus/mobileapps/1/pages/2/Content.xaml");
        expect(contentUrlForItem("https://rock.example.org", "https://rock.example.org/full")).toBe("https://rock.example.org/full");
    });

    it("round trips between the content URL and the editor URI", () => {
        const url = contentUrlForItem("https://rock.example.org", item);

        expect(cloudUriForContentUrl(url)).toBe("ttmagnuss://rock.example.org/mobileapps/1/pages/2/Content.xaml");
        expect(contentUrlForCloudUri("ttmagnuss", "rock.example.org", "/mobileapps/1/pages/2/Content.xaml")).toBe(url);
        expect(cloudUriForContentUrl("http://localhost:6229/api/TriumphTech/Magnus/a")).toBe("ttmagnus://localhost:6229/a");
        expect(cloudUriForContentUrl("https://rock.example.org/elsewhere")).toBeNull();
    });

    it("names the file from the last segment", () => {
        expect(fileNameForContentUrl("https://x/api/TriumphTech/Magnus/a/Home%20Page.xaml?v=1")).toBe("Home Page.xaml");
        expect(fileNameForContentUrl("https://x/api/TriumphTech/Magnus/a/")).toBe("content");
    });
});
