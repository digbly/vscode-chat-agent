import { describe, expect, it } from "vitest";

import { isSafeLink, renderMarkdown } from "./markdown";

describe("renderMarkdown", () => {
  it("escapes raw HTML tags", () => {
    const script = renderMarkdown('Hello <script>alert("x")</script>');
    expect(script).not.toContain("<script");
    expect(script).toContain("&lt;script&gt;");

    const image = renderMarkdown('<img src=x onerror="alert(1)">');
    expect(image).not.toContain("<img");
    expect(image).toContain("&lt;img");
    expect(image).toContain("onerror");
  });

  it("rejects javascript: links and leaves them as plain text", () => {
    const direct = renderMarkdown("[click](javascript:alert(1))");
    expect(direct).not.toMatch(/href="\s*javascript:/i);
    expect(direct).not.toContain("<a ");
    expect(direct).toContain("javascript:alert(1)");

    // Entity-encoded and mixed-case schemes are normalized by markdown-it
    // before validation; neither may become a link.
    const encoded = renderMarkdown("[click](javascript&#58;alert(1))");
    expect(encoded).not.toContain("<a ");
    expect(encoded).not.toMatch(/href=/);

    const mixedCase = renderMarkdown("[click](JaVaScRiPt:alert(1))");
    expect(mixedCase).not.toContain("<a ");
    expect(mixedCase).not.toMatch(/href=/);
  });

  it("blocks non-http(s)/mailto schemes and protocol-relative links", () => {
    const sources = [
      "[x](ftp://example.com/file)",
      "[x](data:text/html,<b>hi</b>)",
      "[x](//evil.example/path)",
      "[x](vbscript:msgbox(1))",
    ];
    for (const source of sources) {
      const html = renderMarkdown(source);
      expect(html).not.toContain("<a ");
      expect(html).not.toMatch(/href=/);
    }
  });

  it("keeps http, https and mailto links", () => {
    const https = renderMarkdown("See [the docs](https://example.com/docs?q=1).");
    expect(https).toContain('<a href="https://example.com/docs?q=1">the docs</a>');

    const http = renderMarkdown("[local](http://localhost:3000/)");
    expect(http).toContain('href="http://localhost:3000/"');

    const mail = renderMarkdown("[mail](mailto:dev@example.com)");
    expect(mail).toContain('href="mailto:dev@example.com"');

    const autolink = renderMarkdown("Visit https://example.com now");
    expect(autolink).toContain('<a href="https://example.com">https://example.com</a>');
  });

  it("renders fenced code blocks escaped, with a language label and copy button", () => {
    const html = renderMarkdown('```ts\nconst html = "<b>hi</b>";\n```');
    expect(html).toContain('class="md-code-block"');
    expect(html).toContain('<span class="md-code-lang">ts</span>');
    expect(html).toContain('data-code-copy="true"');
    expect(html).toContain('class="md-copy-btn"');
    expect(html).toContain('class="language-ts"');
    expect(html).toContain("&lt;b&gt;hi&lt;/b&gt;");
    expect(html).not.toContain("<b>hi</b>");
    expect(html).not.toContain("<script");
  });

  it("renders a fallback language label and copy buttons for plain fences", () => {
    const html = renderMarkdown("```\nplain text\n```");
    expect(html).toContain("md-code-block");
    expect(html).toContain('data-code-copy="true"');
    expect(html).toContain('<span class="md-code-lang">Code</span>');
    expect(html).toContain("plain text");
  });

  it("uses localized labels for the code-block copy button", () => {
    const html = renderMarkdown("```\nplain\n```", {
      copyLabel: "Kopiuj",
      copiedLabel: "Skopiowano",
      codeLabel: "Kod",
    });
    expect(html).toContain('data-copy-label="Kopiuj"');
    expect(html).toContain('data-copied-label="Skopiowano"');
    expect(html).toContain('<span class="md-code-lang">Kod</span>');
    expect(html).toContain('<span class="md-copy-label">Kopiuj</span>');
  });

  it("escapes labels placed in HTML attributes", () => {
    const html = renderMarkdown("```js\n1\n```", { copyLabel: 'Cop"y <x>' });
    expect(html).not.toContain('data-copy-label="Cop"y');
    expect(html).toContain('data-copy-label="Cop&quot;y &lt;x&gt;"');
  });

  it("renders inline code escaped", () => {
    const html = renderMarkdown("Use `a < b && c` here.");
    expect(html).toContain("<code>a &lt; b &amp;&amp; c</code>");
  });

  it("renders lists and tables", () => {
    const list = renderMarkdown("- one\n- two\n\n1. first\n2. second");
    expect(list).toContain("<ul>");
    expect(list).toContain("<li>one</li>");
    expect(list).toContain("<ol>");
    expect(list).toContain("<li>second</li>");

    const table = renderMarkdown("| Name | Value |\n| --- | --- |\n| a | 1 |");
    expect(table).toContain("<table>");
    expect(table).toContain("<th>Name</th>");
    expect(table).toContain("<td>a</td>");
  });

  it("allows only http, https and mailto URLs", () => {
    expect(isSafeLink("https://example.com")).toBe(true);
    expect(isSafeLink("http://example.com")).toBe(true);
    expect(isSafeLink("mailto:dev@example.com")).toBe(true);
    expect(isSafeLink("javascript:alert(1)")).toBe(false);
    expect(isSafeLink("  java\tscript:alert(1)")).toBe(false);
    expect(isSafeLink("ftp://example.com")).toBe(false);
    expect(isSafeLink("//example.com")).toBe(false);
    expect(isSafeLink("data:text/html,hi")).toBe(false);
  });
});

describe("renderMarkdown images", () => {
  it("renders inline base64 images but blocks remote images as alt text", () => {
    const inline = renderMarkdown("![pixel](data:image/png;base64,iVBORw0KGgo=)");
    expect(inline).toContain("<img");
    expect(inline).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(inline).toContain('alt="pixel"');

    const remote = renderMarkdown("![tracker](https://evil.example/pixel.png)");
    expect(remote).not.toContain("<img");
    expect(remote).toContain("tracker");
  });

  it("does not turn data: image URLs into clickable links", () => {
    const html = renderMarkdown("[click](data:image/png;base64,iVBORw0KGgo=)");
    expect(html).toContain("<a");
    expect(html).not.toContain('href="data:');
  });
});
