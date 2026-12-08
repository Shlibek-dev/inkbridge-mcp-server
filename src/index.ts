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
  const server = new McpServer({
    name: "InkBridge MCP",
    version: "1.0.0",
  });

  // 1. LIST: Ultra-compact index of .md files + HEAD commit SHA
  server.tool(
    "list_md_files",
    "List all Markdown (.md) files in the workspace repo and get the latest commit SHA.",
    {},
    async () => {
      const branch = env.GITHUB_BRANCH || "main";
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
            text: `HEAD: ${headSha.slice(0, 7)}\nFiles:\n${mdFiles.join("\n") || "(none)"}`,
          },
        ],
      };
    }
  );

  // 2. READ: Fetch full file content + blob SHA (use once per file, then use diffs)
  server.tool(
    "read_md_file",
    "Read the full content and current sha of a Markdown file.",
    { path: z.string().describe("Repo path, e.g. 'Lura_ID.md' or 'scenes/SC-0018.md'") },
    async ({ path }) => {
      const branch = env.GITHUB_BRANCH || "main";
      const file = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${branch}`);
      const content = decodeBase64(file.content || "");
      return {
        content: [
          {
            type: "text",
            text: `FILE: ${file.path} | SHA: ${file.sha}\n---\n${content}`,
          },
        ],
      };
    }
  );

  // 3. DELTA DIFF: Fetch ONLY new changes since a commit (saves massive context tokens)
  server.tool(
    "get_recent_changes",
    "Fetch ONLY the unified git patch diff of recent edits without re-downloading full files.",
    {
      since_commit: z
        .string()
        .optional()
        .describe("Optional short/full commit SHA to diff from. Defaults to HEAD~1 (last commit)."),
    },
    async ({ since_commit }) => {
      const branch = env.GITHUB_BRANCH || "main";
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
                ? `NOW AT: ${latestSha}\n${diffs.join("\n\n")}`
                : `NOW AT: ${latestSha} — No .md changes since ${base}.`,
          },
        ],
      };
    }
  );

  // 4. PATCH: Surgical search-and-replace update (Claude sends only changed lines)
  server.tool(
    "patch_md_file",
    "Update a specific section of an existing .md file via exact search-and-replace without rewriting the whole file.",
    {
      path: z.string().describe("Path to the .md file"),
      find: z.string().describe("Exact existing text snippet to replace"),
      replace: z.string().describe("New replacement text"),
      message: z.string().optional().describe("Short commit message"),
    },
    async ({ path, find, replace, message }) => {
      const branch = env.GITHUB_BRANCH || "main";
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
            text: `Patched ${path} (commit ${res.commit.sha.slice(0, 7)}).`,
          },
        ],
      };
    }
  );

  // 5. WRITE / APPEND: Create a new .md file, overwrite, or append to the end
  server.tool(
    "write_md_file",
    "Create a new .md file, append to the end of an existing one, or overwrite it.",
    {
      path: z.string().describe("Path to the .md file (must end with .md)"),
      content: z.string().describe("Markdown text to write or append"),
      mode: z
        .enum(["create_or_overwrite", "append"])
        .default("create_or_overwrite")
        .describe("Use 'append' to add to the bottom of a log/scene file without reading it first"),
      message: z.string().optional().describe("Short commit message"),
    },
    async ({ path, content, mode, message }) => {
      if (!path.endsWith(".md")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Only .md files are permitted in InkBridge." }],
        };
      }

      const branch = env.GITHUB_BRANCH || "main";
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
            text: `Saved ${path} (${mode}, commit ${res.commit.sha.slice(0, 7)}).`,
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
