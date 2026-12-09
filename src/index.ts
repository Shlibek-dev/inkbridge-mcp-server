import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";

export interface Env {
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;
  MCP_AUTH_TOKEN: string;
}

// --- UTF-8 Safe Base64 Helpers ---
function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(base64: string): string {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// --- GitHub REST API Helper ---
async function ghFetch(env: Env, path: string, init?: RequestInit) {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "InkBridge-MCP/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init?.headers || {}),
    },
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${data.message || res.statusText}`);
  }
  return data;
}

// --- Build Stateless MCP Server ---
function buildServer(env: Env) {
  const repoSlug = `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const branchName = env.GITHUB_BRANCH || "main";

  const server = new McpServer(
    {
      name: "InkBridge MCP",
      version: "1.2.0",
    },
    {
      instructions: `GitHub Markdown (.md) vault connector for ${repoSlug} (branch: ${branchName}). Use these tools whenever searching, reading, diffing, patching, writing, moving/renaming, or deleting Markdown (.md) files in the configured GitHub repository. Prefer search_md_vault to locate keywords across files, get_recent_changes for delta diffs, patch_md_file for targeted edits, and write_md_file with mode 'append' for adding to logs or notes. Prefer read_md_section over read_md_file for large files: call it with no heading first to list a file's headings (TOC), then with heading to extract just the section you need — this minimizes context usage.`,
    }
  );

  // 1. LIST: Ultra-compact index of .md files + HEAD commit SHA
  server.tool(
    "list_md_files",
    `List all Markdown (.md) files in the configured GitHub repository (${repoSlug}) and get the latest GitHub commit SHA.`,
    {},
    async () => {
      const branch = branchName;
      const ref = await ghFetch(env, `/git/ref/heads/${branch}`);
      const headSha: string = ref.object.sha;
      const tree = await ghFetch(env, `/git/trees/${headSha}?recursive=1`);
      const mdFiles = (tree.tree || [])
        .filter((item: any) => item.type === "blob" && item.path.endsWith(".md"))
        .map((item: any) => `${item.path} (${item.size}B)`);

      return {
        content: [
          {
            type: "text",
            text: `GitHub Repo: ${repoSlug} (${branch})\nHEAD: ${headSha.slice(0, 7)}\nFiles:\n${mdFiles.join("\n") || "(none)"}`,
          },
        ],
      };
    }
  );

  // 2. SEARCH: Fast keyword/line search across .md files without reading full files into context
  server.tool(
    "search_md_vault",
    `Search for text or keywords across all Markdown (.md) files in the GitHub repository (${repoSlug}) and return only matching file paths, line numbers, and snippets without reading entire files.`,
    {
      query: z.string().min(1).describe("Keyword or phrase to search for across .md files"),
      case_sensitive: z
        .boolean()
        .default(false)
        .describe("Whether the search should match exact uppercase/lowercase (default: false)"),
      max_results: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(25)
        .describe("Maximum number of matching lines/snippets to return (default: 25)"),
    },
    async ({ query, case_sensitive, max_results }) => {
      const branch = branchName;
      const ref = await ghFetch(env, `/git/ref/heads/${branch}`);
      const headSha: string = ref.object.sha;
      const tree = await ghFetch(env, `/git/trees/${headSha}?recursive=1`);
      const mdBlobs = (tree.tree || []).filter(
        (item: any) => item.type === "blob" && item.path.endsWith(".md")
      );

      // Tier 1: Direct parallel blob scan (zero indexing delay; safe within 50-subrequest free limit)
      if (mdBlobs.length <= 45) {
        const needle = case_sensitive ? query : query.toLowerCase();
        const hits: string[] = [];

        for (let i = 0; i < mdBlobs.length && hits.length < max_results; i += 6) {
          const batch = mdBlobs.slice(i, i + 6);
          const blobs = await Promise.all(
            batch.map((item: any) => ghFetch(env, `/git/blobs/${item.sha}`))
          );

          for (let j = 0; j < batch.length && hits.length < max_results; j++) {
            const filePath: string = batch[j].path;
            const text = decodeBase64(blobs[j].content || "");
            const lines = text.split(/\r?\n/);

            for (let lineIdx = 0; lineIdx < lines.length && hits.length < max_results; lineIdx++) {
              const line = lines[lineIdx];
              const haystack = case_sensitive ? line : line.toLowerCase();
              if (haystack.includes(needle)) {
                const trimmed = line.trim().slice(0, 220);
                hits.push(`${filePath}:${lineIdx + 1}: ${trimmed}`);
              }
            }
          }
        }

        return {
          content: [
            {
              type: "text",
              text:
                hits.length > 0
                  ? `GitHub Repo: ${repoSlug} | Query: "${query}" (${hits.length} match${hits.length === 1 ? "" : "es"})\n${hits.join("\n")}`
                  : `GitHub Repo: ${repoSlug} | Query: "${query}" — No matches found across ${mdBlobs.length} .md file(s).`,
            },
          ],
        };
      }

      // Tier 2: Fallback to GitHub Code Search API when vault exceeds 45 .md files
      const q = encodeURIComponent(`${query} repo:${repoSlug} extension:md`);
      const searchUrl = `https://api.github.com/search/code?q=${q}&per_page=${Math.min(max_results, 30)}`;
      const res = await fetch(searchUrl, {
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github.text-match+json",
          "User-Agent": "InkBridge-MCP/1.0",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`GitHub Search API ${res.status}: ${data.message || res.statusText}`);
      }

      const hits: string[] = [];
      for (const item of data.items || []) {
        const fragments = (item.text_matches || [])
          .map((m: any) => m.fragment?.replace(/\s+/g, " ").trim().slice(0, 220))
          .filter(Boolean);
        if (fragments.length > 0) {
          for (const frag of fragments) {
            if (hits.length < max_results) hits.push(`${item.path}: ${frag}`);
          }
        } else if (hits.length < max_results) {
          hits.push(`${item.path}: (matched in file)`);
        }
      }

      return {
        content: [
          {
            type: "text",
            text:
              hits.length > 0
                ? `GitHub Repo: ${repoSlug} | Query: "${query}" (${hits.length} match${hits.length === 1 ? "" : "es"})\n${hits.join("\n")}`
                : `GitHub Repo: ${repoSlug} | Query: "${query}" — No matches found.`,
          },
        ],
      };
    }
  );

  // 3. READ: Fetch full file content + blob SHA (use once per file, then use diffs)
  server.tool(
    "read_md_file",
    `Read the full content and current blob SHA of a Markdown (.md) file from the GitHub repository (${repoSlug}).`,
    {
      path: z
        .string()
        .describe("GitHub repository file path, e.g. 'report.md' or 'archive/report03.md'"),
    },
    async ({ path }) => {
      const branch = branchName;
      const file = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${branch}`);
      const content = decodeBase64(file.content || "");
      return {
        content: [
          {
            type: "text",
            text: `GitHub Repo: ${repoSlug}\nFILE: ${file.path} | SHA: ${file.sha}\n---\n${content}`,
          },
        ],
      };
    }
  );

  // READ SECTION / TOC: Extract a specific Markdown heading section OR list all headings (TOC)
server.tool(
  "read_md_section",
  `Read only a specific Markdown heading section from a .md file in the GitHub repository (${repoSlug}), or omit 'heading' to list the file's headings (Table of Contents) without loading the full document.`,
  {
    path: z
      .string()
      .describe("GitHub repository file path, e.g. 'testing.md' or 'projects/roadmap.md'"),
    heading: z
      .string()
      .optional()
      .describe("Heading title to extract, with or without leading '#' (e.g. 'Milestones'). Omit to return only the list of headings in the file."),
    include_subheadings: z
      .boolean()
      .default(true)
      .describe("Include nested deeper subheadings under the matched section (default: true)"),
  },
  async ({ path, heading, include_subheadings }) => {
    if (!path.endsWith(".md")) {
      return {
        isError: true,
        content: [{ type: "text", text: "Only .md files are supported." }],
      };
    }

    const branch = branchName;
    const file = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${branch}`);
    const content = decodeBase64(file.content || "");
    const lines = content.split(/\r?\n/);

    const targetTitle = heading?.replace(/^#+\s*/, "").trim().toLowerCase() || "";
    let inCodeFence = false;
    let startIdx = -1;
    let startLevel = 0;
    const availableHeadings: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(```|~~~)/.test(line)) {
        inCodeFence = !inCodeFence;
        continue;
      }
      if (inCodeFence) continue;

      const match = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
      if (!match) continue;

      const level = match[1].length;
      const title = match[2].trim();
      availableHeadings.push(`L${i + 1}: ${"#".repeat(level)} ${title}`);

      if (!targetTitle) continue;

      if (startIdx === -1 && title.toLowerCase() === targetTitle) {
        startIdx = i;
        startLevel = level;
      } else if (startIdx !== -1) {
        const shouldStop = include_subheadings ? level <= startLevel : true;
        if (shouldStop) {
          const slice = lines.slice(startIdx, i).join("\n").trim();
          return {
            content: [
              {
                type: "text",
                text: `GitHub Repo: ${repoSlug}\nFILE: ${file.path} (lines ${startIdx + 1}-${i})\n---\n${slice}`,
              },
            ],
          };
        }
      }
    }

    if (!targetTitle) {
      return {
        content: [
          {
            type: "text",
            text: `GitHub Repo: ${repoSlug}\nFILE: ${file.path} (${lines.length} lines) — Headings:\n${availableHeadings.join("\n") || "(no Markdown headings found)"}`,
          },
        ],
      };
    }

    if (startIdx !== -1) {
      const slice = lines.slice(startIdx).join("\n").trim();
      return {
        content: [
          {
            type: "text",
            text: `GitHub Repo: ${repoSlug}\nFILE: ${file.path} (lines ${startIdx + 1}-${lines.length})\n---\n${slice}`,
          },
        ],
      };
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Heading "${heading}" not found in ${file.path}.\nAvailable headings:\n${availableHeadings.join("\n") || "(none)"}`,
        },
      ],
    };
  }
);

  // 4. DELTA DIFF: Fetch ONLY new changes since a commit (saves massive context tokens)
  server.tool(
    "get_recent_changes",
    `Fetch ONLY the unified GitHub commit patch diff of recent .md edits in ${repoSlug} without re-downloading full files.`,
    {
      since_commit: z
        .string()
        .optional()
        .describe("Optional GitHub short/full commit SHA to diff from. Defaults to HEAD~1 (last commit)."),
    },
    async ({ since_commit }) => {
      const branch = branchName;
      const base = since_commit?.trim() || `${branch}~1`;
      const cmp = await ghFetch(env, `/compare/${base}...${branch}`);
      const latestSha = cmp.commits?.at(-1)?.sha?.slice(0, 7) || branch;

      const diffs = (cmp.files || [])
        .filter((f: any) => f.filename.endsWith(".md"))
        .map((f: any) => `### ${f.filename} (${f.status})\n\`\`\`diff\n${f.patch || "(no text diff)"}\n\`\`\``);

      return {
        content: [
          {
            type: "text",
            text:
              diffs.length > 0
                ? `GitHub Repo: ${repoSlug}\nNOW AT: ${latestSha}\n${diffs.join("\n\n")}`
                : `GitHub Repo: ${repoSlug}\nNOW AT: ${latestSha} — No .md changes since ${base}.`,
          },
        ],
      };
    }
  );

  // 5. PATCH: Surgical search-and-replace update (Claude sends only changed lines)
  server.tool(
    "patch_md_file",
    `Update a specific section of an existing .md file in the GitHub repository (${repoSlug}) via exact search-and-replace and commit to GitHub.`,
    {
      path: z.string().describe("Path to the .md file in the GitHub repository"),
      find: z.string().describe("Exact existing text snippet to replace"),
      replace: z.string().describe("New replacement text"),
      message: z.string().optional().describe("Short GitHub commit message"),
    },
    async ({ path, find, replace, message }) => {
      const branch = branchName;
      const file = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${branch}`);
      const current = decodeBase64(file.content || "");

      if (!current.includes(find)) {
        return {
          isError: true,
          content: [{ type: "text", text: `Patch failed: target snippet not found in ${path}.` }],
        };
      }

      const updated = current.replace(find, replace);
      const res = await ghFetch(env, `/contents/${encodeURI(path)}`, {
        method: "PUT",
        body: JSON.stringify({
          message: message || `InkBridge patch: ${path}`,
          content: encodeBase64(updated),
          sha: file.sha,
          branch,
        }),
      });

      return {
        content: [
          {
            type: "text",
            text: `Patched ${path} in GitHub repo ${repoSlug} (commit ${res.commit.sha.slice(0, 7)}).`,
          },
        ],
      };
    }
  );

  // 6. WRITE / APPEND: Create a new .md file, overwrite, or append to the end
  server.tool(
    "write_md_file",
    `Create a new .md file, append to the end of an existing one, or overwrite it and commit directly to the GitHub repository (${repoSlug}).`,
    {
      path: z.string().describe("Path to the .md file in GitHub (must end with .md)"),
      content: z.string().describe("Markdown text to write or append"),
      mode: z
        .enum(["create_or_overwrite", "append"])
        .default("create_or_overwrite")
        .describe("Use 'append' to add to the bottom of a log/scene file without reading it first"),
      message: z.string().optional().describe("Short GitHub commit message"),
    },
    async ({ path, content, mode, message }) => {
      if (!path.endsWith(".md")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Only .md files are permitted in InkBridge." }],
        };
      }

      const branch = branchName;
      let existingSha: string | undefined;
      let finalContent = content;

      try {
        const existing = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${branch}`);
        existingSha = existing.sha;
        if (mode === "append") {
          const prev = decodeBase64(existing.content || "");
          finalContent = `${prev.replace(/\n+$/, "")}\n\n${content}`;
        }
      } catch {
        // File does not exist yet — will create new
      }

      const res = await ghFetch(env, `/contents/${encodeURI(path)}`, {
        method: "PUT",
        body: JSON.stringify({
          message: message || `InkBridge ${mode}: ${path}`,
          content: encodeBase64(finalContent),
          ...(existingSha ? { sha: existingSha } : {}),
          branch,
        }),
      });

      return {
        content: [
          {
            type: "text",
            text: `Saved ${path} to GitHub repo ${repoSlug} (${mode}, commit ${res.commit.sha.slice(0, 7)}).`,
          },
        ],
      };
    }
  );

  // 7. MOVE / RENAME: Atomically rename or move a .md file across directories in a single commit
  server.tool(
    "move_md_file",
    `Rename a Markdown (.md) file or move it to another folder/directory in the GitHub repository (${repoSlug}) in a single atomic Git commit without re-downloading its contents.`,
    {
      from_path: z.string().describe("Current .md file path in GitHub, e.g. 'notes/draft.md'"),
      to_path: z.string().describe("New .md file path in GitHub, e.g. 'archive/2026/final.md'"),
      overwrite: z
        .boolean()
        .default(false)
        .describe("Whether to overwrite if a file already exists at to_path (default: false)"),
      message: z.string().optional().describe("Short GitHub commit message"),
    },
    async ({ from_path, to_path, overwrite, message }) => {
      const src = from_path.replace(/^\/+/, "");
      const dst = to_path.replace(/^\/+/, "");

      if (!src.endsWith(".md") || !dst.endsWith(".md")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Both from_path and to_path must end with .md." }],
        };
      }
      if (src === dst) {
        return {
          isError: true,
          content: [{ type: "text", text: "from_path and to_path are identical." }],
        };
      }

      const branch = branchName;
      const ref = await ghFetch(env, `/git/ref/heads/${branch}`);
      const headCommitSha: string = ref.object.sha;
      const headCommit = await ghFetch(env, `/git/commits/${headCommitSha}`);
      const baseTreeSha: string = headCommit.tree.sha;

      const tree = await ghFetch(env, `/git/trees/${baseTreeSha}?recursive=1`);
      const entries: any[] = tree.tree || [];

      const srcEntry = entries.find((item: any) => item.type === "blob" && item.path === src);
      if (!srcEntry) {
        return {
          isError: true,
          content: [{ type: "text", text: `Move failed: source file '${src}' not found.` }],
        };
      }

      const dstEntry = entries.find((item: any) => item.type === "blob" && item.path === dst);
      if (dstEntry && !overwrite) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Move blocked: destination '${dst}' already exists. Pass overwrite: true to replace it.`,
            },
          ],
        };
      }

      const newTree = await ghFetch(env, `/git/trees`, {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: [
            { path: dst, mode: srcEntry.mode || "100644", type: "blob", sha: srcEntry.sha },
            { path: src, mode: srcEntry.mode || "100644", type: "blob", sha: null },
          ],
        }),
      });

      const newCommit = await ghFetch(env, `/git/commits`, {
        method: "POST",
        body: JSON.stringify({
          message: message || `InkBridge move: ${src} -> ${dst}`,
          tree: newTree.sha,
          parents: [headCommitSha],
        }),
      });

      await ghFetch(env, `/git/refs/heads/${branch}`, {
        method: "PATCH",
        body: JSON.stringify({ sha: newCommit.sha, force: false }),
      });

      return {
        content: [
          {
            type: "text",
            text: `Moved ${src} -> ${dst} in GitHub repo ${repoSlug} (commit ${newCommit.sha.slice(0, 7)}).`,
          },
        ],
      };
    }
  );

  // 8. DELETE: Remove an obsolete .md file with explicit confirmation guardrail
  server.tool(
    "delete_md_file",
    `Delete an existing Markdown (.md) file from the GitHub repository (${repoSlug}). Requires confirm: true and blocks deleting root README.md.`,
    {
      path: z.string().describe("Path to the .md file to delete in GitHub (must end with .md)"),
      confirm: z
        .boolean()
        .describe("Must be set to true to confirm deletion of the file in GitHub"),
      message: z.string().optional().describe("Short GitHub commit message"),
    },
    async ({ path, confirm, message }) => {
      const target = path.replace(/^\/+/, "");

      if (!confirm) {
        return {
          isError: true,
          content: [{ type: "text", text: "Delete aborted: set confirm: true to delete a file." }],
        };
      }
      if (!target.endsWith(".md")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Only .md files can be deleted via InkBridge." }],
        };
      }
      if (target.toLowerCase() === "readme.md") {
        return {
          isError: true,
          content: [{ type: "text", text: "Delete blocked: root README.md is protected." }],
        };
      }

      const branch = branchName;
      const existing = await ghFetch(env, `/contents/${encodeURI(target)}?ref=${branch}`);

      const res = await ghFetch(env, `/contents/${encodeURI(target)}`, {
        method: "DELETE",
        body: JSON.stringify({
          message: message || `InkBridge delete: ${target}`,
          sha: existing.sha,
          branch,
        }),
      });

      return {
        content: [
          {
            type: "text",
            text: `Deleted ${target} from GitHub repo ${repoSlug} (commit ${res.commit.sha.slice(0, 7)}).`,
          },
        ],
      };
    }
  );

  return server;
}

// --- Worker Entrypoint with Secret-Path Auth (No OAuth required on Free tier) ---
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const expectedPath = `/mcp/${env.MCP_AUTH_TOKEN}`;

    if (!env.MCP_AUTH_TOKEN || !url.pathname.startsWith(expectedPath)) {
      return new Response(JSON.stringify({ error: "Not Found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    const server = buildServer(env);
    return createMcpHandler(server, { route: expectedPath })(request, env, ctx);
  },
};
