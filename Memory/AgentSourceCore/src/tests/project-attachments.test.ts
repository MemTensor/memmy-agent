import { expect, it } from "vitest";
import { PROJECT_MEMORY_MAX_REQUEST_BYTES, withProjectImages } from "../project-image.js";
import { prepareProjectQuery, prepareTurnQuery, projectQueryContent, projectQuestionText, projectUserBlocks } from "../project-attachments.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const url = "data:image/png;base64," + png;

it("keeps the original text if the combined image and request size exceeds the project limit", () => {
  const request = { query: "分析 [image 1]", answer: "长".repeat(32_000) };
  const large = "data:image/png;base64," + "A".repeat(PROJECT_MEMORY_MAX_REQUEST_BYTES - 100_000);
  expect(withProjectImages(request, [large])).toBe(request);
  expect(withProjectImages(request, [url])).toEqual({ ...request, projectImages: [url] });
  expect(request).not.toHaveProperty("projectImages");
});

it.each([
  ["png", png], ["jpeg", "/9j/AAAA"], ["gif", "R0lGODlhAQABAAAA"],
  ["gif", "R0lGODdhAQABAAAA"], ["webp", "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA=="]
])("recognizes a bare %s embedded between words before secret redaction", (mime, data) => {
  const query = "检查" + data + "是否正常";
  expect(prepareProjectQuery(query)).toEqual({ text: "检查[image 1]是否正常", images: [`data:image/${mime};base64,${data}`] });
  expect(projectQuestionText(query)).toBe("检查[image 1]是否正常");
});

it("preserves each inline position and sends a repeated attachment once", () => {
  const jpeg = "data:image/jpeg;base64,/9j/AAAA";
  expect(projectQueryContent(`前${url}中${jpeg}后 ${png}`, [url])).toEqual([
    { type: "text", text: "前[image 1]中[image 2]后 [image 1]" },
    { type: "image_url", image_url: { url } },
    { type: "image_url", image_url: { url: jpeg } }
  ]);
  expect(prepareProjectQuery(png)).toEqual({ text: "[image 1]", images: [url] });
  expect(prepareProjectQuery(`${png} then ${jpeg}`, [jpeg])).toEqual({
    text: "[image 1] then [image 2]", images: [url, jpeg]
  });
});

it("numbers multiple blocks in reading order for both previews and uploads, restarting per question", () => {
  const jpeg = "data:image/jpeg;base64,/9j/AAAA";
  const blocks = [
    { type: "input_text", text: `Compare ${jpeg} with` },
    { type: "input_image", image_url: url },
    { type: "text", text: `再看${png}` }
  ];
  const images: string[] = [];
  const expected = "Compare [image 1] with\n[image 2]\n再看[image 2]";
  expect(projectUserBlocks(blocks, images)).toBe(expected);
  expect(images).toEqual([jpeg, url]);
  expect(projectUserBlocks(blocks)).toBe(expected);
  expect(projectUserBlocks(blocks.slice(1, 2))).toBe("[image 1]");
});

it("does not promote ordinary Base64, URLs, file bodies or injected images to user images", () => {
  const text = "SGVsbG8gd29ybGQ= https://example.org/" + png;
  expect(projectQueryContent(text)).toBe(text);
  const ordinary = '<file path="docs.md">local text</file> Question';
  expect(prepareTurnQuery(ordinary)).toEqual({ text: ordinary, images: [] });
  expect(projectQueryContent(`before <file path="docs.md">${url}</file> <memmy_project_quote>${png}</memmy_project_quote>after`))
    .toBe("before [文件 docs.md] after");
  const images: string[] = [];
  expect(projectUserBlocks([
    { type: "input_text", text: `before <memmy_memory_context>${url}` },
    { type: "input_image", image_url: url },
    { type: "input_text", text: `${png}</memmy_memory_context>after` }
  ], images)).toBe("before\nafter");
  expect(images).toEqual([]);
});
