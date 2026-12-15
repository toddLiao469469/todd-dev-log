import path from "node:path";
import { h } from "hastscript";
import probe from "probe-image-size";
import sharp from "sharp";
import { SKIP, visit } from "unist-util-visit";

// Used when an image's size cannot be read, so the build never fails because of it.
const FALLBACK_RATIO = 3 / 2;
const PROBE_OPTIONS = {
	open_timeout: 10000,
	response_timeout: 10000,
	read_timeout: 10000,
};

// An HTML comment, or an <img> tag in hand-written HTML (quoted values may contain ">").
// Comments are matched only so the <img> tags inside them are skipped.
const RAW_IMG_TAG = /<!--[\s\S]*?-->|<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
// One attribute at a time, consuming quoted values so text inside them never looks
// like another attribute (e.g. alt="width=100").
const RAW_ATTRIBUTE =
	/\s+([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;

// One lookup per image per build, shared across all posts.
const sizeCache = new Map();

function isRemote(src) {
	return /^(https?:)?\/\//i.test(src);
}

function safeDecodeURI(src) {
	try {
		return decodeURI(src);
	} catch {
		return src;
	}
}

// EXIF orientation 5-8 means the photo is displayed rotated by 90 degrees.
function applyOrientation({ width, height, orientation }) {
	return orientation >= 5
		? { width: height, height: width }
		: { width, height };
}

async function readRemoteSize(url) {
	try {
		return applyOrientation(await probe(url, PROBE_OPTIONS));
	} catch (error) {
		console.warn(
			`[image-gallery] Could not read size of ${url}: ${error.message}`,
		);
		return null;
	}
}

async function readLocalSize(filePath) {
	try {
		return applyOrientation(await sharp(filePath).metadata());
	} catch (error) {
		console.warn(
			`[image-gallery] Could not read size of ${filePath}: ${error.message}`,
		);
		return null;
	}
}

function getImageSize(src, file) {
	let key;
	let read;
	if (isRemote(src)) {
		key = src.startsWith("//") ? `https:${src}` : src;
		read = () => readRemoteSize(key);
	} else if (src.startsWith("data:")) {
		return Promise.resolve(null);
	} else if (src.startsWith("/")) {
		key = path.join(process.cwd(), "public", safeDecodeURI(src));
		read = () => readLocalSize(key);
	} else if (file.path) {
		key = path.resolve(path.dirname(file.path), safeDecodeURI(src));
		read = () => readLocalSize(key);
	} else {
		return Promise.resolve(null);
	}

	if (!sizeCache.has(key)) sizeCache.set(key, read());
	return sizeCache.get(key);
}

// Attributes to add to a remote image that the author hasn't set already.
function missingImageAttributes(size, has) {
	const attributes = {};
	if (size && !has("width") && !has("height")) {
		attributes.width = size.width;
		attributes.height = size.height;
	}
	if (!has("loading")) attributes.loading = "lazy";
	if (!has("decoding")) attributes.decoding = "async";
	return attributes;
}

// Returns the attributes plus where parsing stopped, which is the closing "/>" or ">"
// when the tag is well-formed.
function parseRawAttributes(tag) {
	const attributes = new Map();
	let end = "<img".length;
	RAW_ATTRIBUTE.lastIndex = end;
	let match = RAW_ATTRIBUTE.exec(tag);
	while (match) {
		const [, name, double, single, bare] = match;
		attributes.set(name.toLowerCase(), double ?? single ?? bare ?? "");
		end = RAW_ATTRIBUTE.lastIndex;
		match = RAW_ATTRIBUTE.exec(tag);
	}
	return { attributes, end };
}

async function addRawImageAttributes(tag, file) {
	if (tag.startsWith("<!--")) return tag;

	const { attributes, end } = parseRawAttributes(tag);
	// Leave tags we could not read to the end untouched (e.g. a missing space in
	// src="a.jpg"width="300"), so an attribute the author already set is never missed.
	if (!/^\s*\/?>$/.test(tag.slice(end))) return tag;

	const src = attributes.get("src");
	if (!src || !isRemote(src)) return tag;

	const size = await getImageSize(src, file);
	const extra = Object.entries(
		missingImageAttributes(size, (name) => attributes.has(name)),
	)
		.map(([name, value]) => ` ${name}="${value}"`)
		.join("");
	return `${tag.slice(0, end)}${extra}${tag.slice(end)}`;
}

/**
 * - Turns `:::gallery` blocks into a justified photo grid (equal row height, no cropping).
 * - Adds width/height and lazy loading to remote images, including <img> tags in
 *   hand-written HTML, so they don't shift the layout while loading.
 *
 * Runs before Astro's own image handling, so local image paths are still relative.
 * Hand-written HTML is still unparsed `raw` text here: it's edited as text on purpose,
 * because re-parsing the tree (rehype-raw) would drop expressive-code's code block meta.
 */
export function rehypeImageGallery() {
	return async (tree, file) => {
		const galleryItems = [];

		visit(tree, "element", (node) => {
			if (node.tagName !== "gallery") return;

			const images = [];
			visit(node, (child) => {
				if (child.type === "element" && child.tagName === "img") {
					images.push(child);
				} else if (child.type === "raw" && /<img\b/i.test(child.value)) {
					console.warn(
						`[image-gallery] HTML <img> inside :::gallery is ignored, use ![]() instead (${file.path})`,
					);
				}
			});
			if (images.length === 0) {
				console.warn(`[image-gallery] Empty :::gallery in ${file.path}`);
			}

			node.tagName = "div";
			node.properties = { className: ["image-gallery"] };
			// Don't add a class to the <img> itself: Astro re-renders local images from their
			// properties and would output `className` as-is. Style it through the wrapper.
			node.children = images.map((img) => {
				const item = h("span", { className: ["image-gallery-item"] }, [img]);
				galleryItems.push({ item, img });
				return item;
			});
			return SKIP;
		});

		const images = [];
		const rawNodes = [];
		visit(tree, (node) => {
			if (
				node.type === "element" &&
				node.tagName === "img" &&
				typeof node.properties?.src === "string"
			) {
				images.push(node);
			} else if (node.type === "raw" && /<img\b/i.test(node.value)) {
				rawNodes.push(node);
			}
		});

		const sizes = new Map();
		await Promise.all([
			...images.map(async (img) => {
				const { src } = img.properties;
				const size = await getImageSize(src, file);
				sizes.set(img, size);

				// Local images are sized and lazy-loaded by Astro itself.
				if (!isRemote(src)) return;
				Object.assign(
					img.properties,
					missingImageAttributes(size, (name) => img.properties[name] != null),
				);
			}),
			...rawNodes.map(async (node) => {
				const tags = node.value.match(RAW_IMG_TAG) ?? [];
				const updated = await Promise.all(
					tags.map((tag) => addRawImageAttributes(tag, file)),
				);
				let index = 0;
				node.value = node.value.replace(RAW_IMG_TAG, () => updated[index++]);
			}),
		]);

		for (const { item, img } of galleryItems) {
			const size = sizes.get(img);
			const ratio = size ? size.width / size.height : FALLBACK_RATIO;
			item.properties.style = `--ratio: ${ratio.toFixed(4)}`;
		}
	};
}
