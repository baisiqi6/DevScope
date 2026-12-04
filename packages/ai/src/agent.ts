/**
 * @package @devscope/ai/agent
 * @description OpenAI-compatible Agent 集成模块
 *
 * 将 DevScope Skills 包装为模型可调用的 Tools，
 * 实现 Agent 自主决策和多工具协作。
 *
 * @module agent
 */

import OpenAI from "openai";
import {
  buildChatRequestBody,
  resolveProviderCapabilities,
} from "./request-builder";
import { z } from "zod";
import { GitHubClient, repositoryAnalysisSchema } from "@devscope/shared";
import { resolveOpenAICompatibleConfig } from "./config.js";

// ============================================================================
// 类型定义
// ============================================================================

/**
 * Agent Tool 定义
 */
export interface AgentTool<TInput = unknown, TOutput = unknown> {
  /** 工具名称 */
  name: string;
  /** 工具描述 */
  description: string;
  /** 输入 Schema (Zod) */
  inputSchema: z.ZodTypeAny;
  /** 执行函数 */
  handler: (input: TInput) => Promise<TOutput>;
}

/**
 * Agent 提供者类型
 */
type AgentProviderType = "openai-compatible";

/**
 * Agent 配置
 */
export interface DevScopeAgentConfig {
  /** AI 提供者类型 (默认自动检测) */
  provider?: AgentProviderType;
  /** API Key (默认从环境变量读取) */
  apiKey?: string;
  /** API Base URL (用于 openai-compatible 模式) */
  baseURL?: string;
  /** 使用的模型 (默认: deepseek-chat) */
  model?: string;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 系统提示词 */
  systemPrompt?: string;
  /** 启用的工具列表 (默认全部启用) */
  enabledTools?: string[];
  /** 单次执行允许的最大工具轮次 */
  maxToolRounds?: number;
  githubToken?: string;
  /** 默认允许单用户从环境变量获取 GitHub 凭据 */
  allowEnvGitHubFallback?: boolean;
  allowedRepos?: string[];
  /** 只采集已确认公开的仓库 */
  publicOnly?: boolean;
}

/**
 * Agent 执行结果
 */
export interface AgentResult<T = unknown> {
  /** 最终输出 */
  output: T;
  /** 执行的工具调用记录 */
  toolCalls: Array<{
    tool: string;
    input: unknown;
    output: unknown;
  }>;
  /** Token 使用统计 */
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

/**
 * 流式输出的回调
 */
export interface StreamCallbacks {
  /** 收到文本块时调用 */
  onText?: (text: string) => void;
  /** 开始工具调用时调用 */
  onToolUse?: (name: string, input: unknown) => void;
  /** 工具调用完成时调用 */
  onToolResult?: (name: string, result: unknown) => void;
  /** 思考过程中调用 */
  onThinking?: (thinking: string) => void;
}

// ============================================================================
// 内置 Tools
// ============================================================================

/**
 * repo-fetch 工具输入 Schema
 */
export const RepoFetchToolInputSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
  includeIssues: z.boolean().default(false),
  includeCommits: z.boolean().default(false),
  issuesLimit: z.number().min(1).max(100).default(10),
  commitsLimit: z.number().min(1).max(100).default(10),
});

/**
 * repo-analyze 工具输入 Schema
 */
export const RepoAnalyzeToolInputSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
  context: z.string().optional(),
});

const ReportAnalysisSchema = repositoryAnalysisSchema.extend({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
});

/**
 * report-generate 工具输入 Schema
 */
export const ReportGenerateToolInputSchema = z.object({
  title: z.string().min(1),
  type: z.enum(["summary", "detailed", "comparison"]).default("summary"),
  analyses: z.array(ReportAnalysisSchema).default([]),
  format: z.enum(["json", "markdown", "html"]).default("markdown"),
});

// ============================================================================
// Tool Handlers
// ============================================================================

type GitHubToolConfig = Pick<DevScopeAgentConfig, "githubToken" | "allowEnvGitHubFallback" | "publicOnly"> & {
  allowedRepos?: ReadonlySet<string>;
};

function createRepoClient(fullName: string, config: GitHubToolConfig) {
  if (config.allowedRepos && !config.allowedRepos.has(fullName.toLowerCase())) {
    throw new Error("Repository is not allowed");
  }
  const { githubToken, allowEnvGitHubFallback } = config;
  if (allowEnvGitHubFallback === false && !githubToken?.trim()) {
    throw new Error("GitHub credential required");
  }
  return new GitHubClient(githubToken, { allowEnvFallback: allowEnvGitHubFallback });
}

async function fetchRepositoryData(
  client: GitHubClient,
  owner: string,
  repo: string,
  options: { publicOnly?: boolean; issuesLimit?: number; commitsLimit?: number },
) {
  const repository = client.getRepository(owner, repo);
  if (options.publicOnly && (await repository).isPrivate !== false) {
    throw new Error("Only public repositories are supported");
  }
  return Promise.all([
    repository,
    options.issuesLimit === undefined ? undefined : client.getIssues(owner, repo, options.issuesLimit),
    options.commitsLimit === undefined ? undefined : client.getCommits(owner, repo, options.commitsLimit),
  ]);
}

/**
 * repo-fetch 工具处理器
 */
async function handleRepoFetch(input: z.infer<typeof RepoFetchToolInputSchema>, config: GitHubToolConfig) {
  const [owner, repo] = input.repo.split("/");
  const client = createRepoClient(input.repo, config);
  const [repository, issues, commits] = await fetchRepositoryData(client, owner, repo, {
    publicOnly: config.publicOnly,
    issuesLimit: input.includeIssues ? input.issuesLimit : undefined,
    commitsLimit: input.includeCommits ? input.commitsLimit : undefined,
  });

  return {
    repository,
    issues,
    commits,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * repo-analyze 工具处理器
 */
function createRepoAnalyzeHandler(config: GitHubToolConfig) {
  return async (input: z.infer<typeof RepoAnalyzeToolInputSchema>) => {
    const client = createRepoClient(input.repo, config);
    const [owner, repoName] = input.repo.split("/");
    const currentDate = new Date().toISOString().split('T')[0]; // 当前日期 YYYY-MM-DD

    let prompt = `请分析 GitHub 仓库 ${owner}/${repoName} 的健康度。`;
    prompt += `\n\n**当前日期**: ${currentDate}（请在分析时参考此日期判断项目活跃度）`;

    try {
      // 获取仓库数据
      const [repository, issues, commits] = await fetchRepositoryData(client, owner, repoName, {
        publicOnly: config.publicOnly,
        issuesLimit: 10,
        commitsLimit: 10,
      });

      // 将真实数据添加到 prompt
      prompt += `\n\n## 仓库真实数据（来自 GitHub API）\n`;
      prompt += `### 基本信息\n`;
      prompt += `- 仓库名: ${repository.fullName}\n`;
      prompt += `- 描述: ${repository.description || "无"}\n`;
      prompt += `- Stars: ${repository.stars}\n`;
      prompt += `- Forks: ${repository.forks}\n`;
      prompt += `- Open Issues: ${repository.openIssues}\n`;
      prompt += `- 主要语言: ${repository.language || "未知"}\n`;
      prompt += `- 创建时间: ${repository.createdAt}\n`;
      prompt += `- 最后更新: ${repository.updatedAt}\n`;
      prompt += `- 最后推送: ${repository.pushedAt}\n`;

      if (issues && issues.length > 0) {
        prompt += `\n### 最近 Issues (${issues.length} 条)\n`;
        issues.slice(0, 5).forEach((issue, i: number) => {
          prompt += `${i + 1}. ${issue.title} (${issue.state}, ${issue.comments} 评论)\n`;
        });
      }

      if (commits && commits.length > 0) {
        prompt += `\n### 最近提交 (${commits.length} 条)\n`;
        commits.slice(0, 5).forEach((commit: any, i: number) => {
          const msg = commit.message.length > 50 ? commit.message.substring(0, 50) + "..." : commit.message;
          prompt += `${i + 1}. ${msg} (${commit.date})\n`;
        });
      }

      prompt += `\n请基于以上真实数据进行分析。`;
    } catch (error) {
      // 受限模式在不可确认可见性或 GitHub 拒绝访问时终止工具，不做无数据分析。
      if (config.publicOnly || config.allowEnvGitHubFallback === false) throw error;
      // 保留单用户在获取数据失败时的降级分析。
      const errorMsg = error instanceof Error ? error.message : String(error);
      prompt += `\n\n⚠️ 警告：无法获取该仓库的真实数据（${errorMsg}）。分析结果可能不准确。`;
    }

    if (input.context) {
      prompt += `\n\n额外上下文：${input.context}`;
    }

    prompt += `\n\n请从以下维度进行分析：
1. 活跃度评估 (high/medium/low/dead)
2. 健康度评分 (0-100)
3. 关键指标
4. 风险因素
5. 机会因素
6. 投资建议 (invest/watch/avoid)
7. 总结

**重要**：所有分析内容必须使用中文输出，包括风险因素描述、机会因素描述和总结。`;

    const { createAI } = await import("./index");
    const result = await createAI().structuredComplete(prompt, {
      schema: repositoryAnalysisSchema,
      toolName: "repository_analysis",
      toolDescription: "生成 GitHub 仓库健康度分析报告",
      system: `你是一个专业的开源项目分析师。请基于提供的真实 GitHub 数据分析仓库的健康度，确保分析结果准确反映仓库当前状态。

**重要提示**：
1. 当前日期是 ${currentDate}。在判断项目活跃度时，请参考此日期来评估最后更新时间、最近提交等时间戳的合理性。不要将2025年或2026年的日期误判为"未来时间"或"数据异常"。
2. **所有分析内容必须使用中文输出**，包括风险因素描述（description）、机会因素描述（description）和总结（summary）。
3. 风险类别（category）只能使用以下英文枚举之一："technical"、"community"、"business"、"compliance"。
4. starsGrowthRate、issueResolutionRate、contributorDiversityScore、风险 severity 和机会 potential 都使用 0-100 量纲；不要输出 0-1 小数或 0-10 分值。
5. 无法从当前 GitHub 样本直接计算的指标必须明确视为 AI 估算，不要伪装成精确统计。
6. 但描述性文本必须是中文。`,
      temperature: 0.3,
    });

    return {
      ...result,
      repo: input.repo,
    };
  };
}

/**
 * report-generate 工具处理器
 */
async function handleReportGenerate(input: z.infer<typeof ReportGenerateToolInputSchema>) {
  const analyses = input.analyses || [];

  if (analyses.length === 0) {
    return {
      title: input.title,
      type: input.type,
      summary: "没有可分析的数据",
      sections: [],
      generatedAt: new Date().toISOString(),
      metadata: {
        totalRepositories: 0,
        topPerformers: [],
        averageHealthScore: 0,
      },
    };
  }

  // 计算统计数据
  const healthScores = analyses
    .map((d: any) => d.healthScore)
    .filter((s): s is number => typeof s === "number");
  const avgScore = healthScores.length > 0
    ? healthScores.reduce((a: number, b: number) => a + b, 0) / healthScores.length
    : 0;

  // 找出表现最好的仓库
  const sorted = [...analyses].sort(
    (a: any, b: any) => (b.healthScore || 0) - (a.healthScore || 0)
  );
  const topPerformers = sorted.slice(0, 5).map((d: any) => d.repository?.fullName || d.repo);

  // 生成总结
  const investCount = analyses.filter((d: any) => d.recommendation === "invest").length;
  const watchCount = analyses.filter((d: any) => d.recommendation === "watch").length;
  const avoidCount = analyses.filter((d: any) => d.recommendation === "avoid").length;

  let summary = `本报告分析了 ${analyses.length} 个开源仓库。`;
  if (avgScore >= 70) {
    summary += `整体表现良好，平均健康度为 ${avgScore.toFixed(1)} 分。`;
  } else if (avgScore >= 50) {
    summary += `整体表现中等，平均健康度为 ${avgScore.toFixed(1)} 分。`;
  } else {
    summary += `整体表现有待提升，平均健康度为 ${avgScore.toFixed(1)} 分。`;
  }
  summary += `\n\n投资建议分布：`;
  summary += `\n- 建议投资: ${investCount} 个`;
  summary += `\n- 建议观望: ${watchCount} 个`;
  summary += `\n- 建议避免: ${avoidCount} 个`;

  const sections = [
    { title: "执行摘要", content: summary, level: 1 },
    { title: "总体统计", content: `总仓库数: ${analyses.length}\n平均健康度: ${avgScore.toFixed(1)}`, level: 1 },
  ];

  if (analyses.length <= 10) {
    sections.push({
      title: "仓库详情",
      content: analyses
        .map((d: any) => {
          const name = d.repository?.fullName || d.repo || "Unknown";
          const score = d.healthScore || "N/A";
          const activity = d.activityLevel || "N/A";
          const recommendation = d.recommendation || "N/A";
          return `- **${name}**: 评分 ${score}, 活跃度 ${activity}, 建议 ${recommendation}`;
        })
        .join("\n"),
      level: 1,
    });
  }

  const report = {
    title: input.title,
    type: input.type,
    summary,
    sections,
    generatedAt: new Date().toISOString(),
    metadata: {
      totalRepositories: analyses.length,
      topPerformers,
      averageHealthScore: Math.round(avgScore),
    },
  };

  // 根据格式返回
  if (input.format === "markdown") {
    let md = `# ${report.title}\n\n`;
    md += `**生成时间**: ${report.generatedAt}\n\n`;
    md += `---\n\n`;
    for (const section of report.sections) {
      const heading = "#".repeat(section.level);
      md += `${heading} ${section.title}\n\n${section.content}\n\n`;
    }
    md += `---\n\n**元数据**\n`;
    md += `- 总仓库数: ${report.metadata.totalRepositories}\n`;
    md += `- 平均健康度: ${report.metadata.averageHealthScore}\n`;
    md += `- 顶级仓库: ${report.metadata.topPerformers.join(", ")}\n`;
    return { format: "markdown", content: md };
  }

  return report;
}

// ============================================================================
// DevScopeAgent 类
// ============================================================================

/**
 * DevScope Agent
 * @description 通过 OpenAI-compatible API 支持自主调用多个工具
 *
 * @example
 * ```typescript
 * const agent = new DevScopeAgent({
 *   model: "deepseek-chat",
 * });
 *
 * // 简单查询
 * const result = await agent.run("分析 vercel/next.js 的健康度");
 *
 * // 流式输出
 * await agent.stream("分析 vercel/next.js 并生成报告", {
 *   onText: (text) => console.log(text),
 *   onToolUse: (name, input) => console.log(`使用工具: ${name}`),
 * });
 * ```
 */
export class DevScopeAgent {
  private providerType: AgentProviderType;
  private openaiClient: OpenAI;
  private model: string;
  private maxTokens: number;
  private systemPrompt: string;
  private enabledTools: string[] | undefined;
  private maxToolRounds: number;
  private tools: Map<string, AgentTool> = new Map();

  constructor(config: DevScopeAgentConfig = {}) {
    this.providerType = config.provider || "openai-compatible";
    const resolvedConfig = resolveOpenAICompatibleConfig(config);

    this.openaiClient = new OpenAI({
      apiKey: resolvedConfig.apiKey,
      baseURL: resolvedConfig.baseURL,
    });
    this.model = resolvedConfig.model;

    this.maxTokens = config.maxTokens || 4096;
    this.systemPrompt = config.systemPrompt || `你是一个专业的开源项目分析师助手。

你可以使用以下工具来帮助用户分析 GitHub 项目：

1. **repo_fetch**: 获取 GitHub 仓库的基础数据（stars、forks、issues、commits 等）
2. **repo_analyze**: 使用 AI 分析仓库的健康度，返回结构化评估
3. **report_generate**: 基于分析结果生成综合报告

工作流程建议：
- 用户请求分析某个仓库时，先使用 repo_fetch 获取数据
- 然后使用 repo_analyze 进行健康度分析
- 如果需要生成报告，使用 report_generate

你可以自主决定使用哪些工具，以及调用的顺序。`;
    this.enabledTools = config.enabledTools;
    this.maxToolRounds = config.maxToolRounds ?? 12;

    console.log(`[DevScopeAgent] Initialized with provider: ${this.providerType}, model: ${this.model}`);

    // 注册内置工具
    this.registerBuiltInTools({
      githubToken: config.githubToken,
      allowEnvGitHubFallback: config.allowEnvGitHubFallback,
      allowedRepos: config.allowedRepos && new Set(config.allowedRepos.map((repo) => repo.toLowerCase())),
      publicOnly: config.publicOnly,
    });
  }

  /**
   * 注册内置工具
   */
  private registerBuiltInTools(config: GitHubToolConfig) {
    // repo-fetch
    this.registerTool({
      name: "repo_fetch",
      description: "获取 GitHub 仓库的基础数据，包括 stars、forks、issues、commits 等。返回仓库的详细信息。",
      inputSchema: RepoFetchToolInputSchema,
      handler: (input: z.infer<typeof RepoFetchToolInputSchema>) => handleRepoFetch(input, config),
    });

    // repo-analyze（通过 GitHub 校验后才初始化分析模型）
    this.registerTool({
      name: "repo_analyze",
      description: "使用 AI 分析 GitHub 仓库的健康度。返回健康度评分、活跃度、风险因素、投资建议等结构化分析结果。工具会自动获取 GitHub 数据进行分析。",
      inputSchema: RepoAnalyzeToolInputSchema,
      handler: createRepoAnalyzeHandler(config),
    });

    // report-generate
    this.registerTool({
      name: "report_generate",
      description: "基于仓库分析结果生成综合报告。支持 summary、detailed、comparison 三种类型，可输出 JSON 或 Markdown 格式。",
      inputSchema: ReportGenerateToolInputSchema,
      handler: handleReportGenerate,
    });
  }

  /**
   * 注册自定义工具
   */
  registerTool<TInput, TOutput>(tool: AgentTool<TInput, TOutput>) {
    this.tools.set(tool.name, tool as AgentTool);
  }

  /**
   * 获取所有工具定义
   */
  private getToolDefinitions() {
    const enabledTools = this.enabledTools || Array.from(this.tools.keys());
    const tools: any[] = [];

    for (const [name, tool] of this.tools) {
      if (enabledTools.includes(name)) {
        tools.push({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: this.zodToJsonSchema(tool.inputSchema),
          },
        });
      }
    }

    return tools;
  }

  /**
   * Zod Schema 转 JSON Schema
   */
  private zodToJsonSchema(schema: z.ZodTypeAny): any {
    const zodDef = (schema as z.ZodObject<any>)._def;

    if (zodDef.typeName === "ZodObject") {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, value] of Object.entries(zodDef.shape())) {
        const fieldSchema = value as z.ZodTypeAny;
        properties[key] = this.convertZodTypeToJsonSchema(fieldSchema);

        const isOptional = fieldSchema.isOptional?.();
        if (!isOptional) {
          required.push(key);
        }
      }

      return {
        type: "object",
        properties,
        required: required.length > 0 ? required : undefined,
      };
    }

    return this.convertZodTypeToJsonSchema(schema);
  }

  private convertZodTypeToJsonSchema(zodType: z.ZodTypeAny): unknown {
    if (zodType instanceof z.ZodString) {
      return { type: "string" };
    }
    if (zodType instanceof z.ZodNumber) {
      const constraint: Record<string, unknown> = { type: "number" };
      const min = (zodType as any)._def.minValue;
      const max = (zodType as any)._def.maxValue;
      if (min !== null && min !== undefined) {
        constraint.minimum = typeof min === "object" ? min.value : min;
      }
      if (max !== null && max !== undefined) {
        constraint.maximum = typeof max === "object" ? max.value : max;
      }
      return constraint;
    }
    if (zodType instanceof z.ZodBoolean) {
      return { type: "boolean" };
    }
    if (zodType instanceof z.ZodArray) {
      return {
        type: "array",
        items: this.convertZodTypeToJsonSchema(zodType.element),
      };
    }
    if (zodType instanceof z.ZodEnum) {
      return { type: "string", enum: (zodType as any)._def.values };
    }
    if (zodType instanceof z.ZodObject) {
      return this.zodToJsonSchema(zodType);
    }
    if (zodType instanceof z.ZodOptional || zodType instanceof z.ZodDefault) {
      return this.convertZodTypeToJsonSchema((zodType as any)._def.innerType);
    }
    if (zodType instanceof z.ZodEffects) {
      return this.convertZodTypeToJsonSchema((zodType as any)._def.schema);
    }

    return { type: "string" };
  }

  /**
   * 执行工具调用
   */
  private async executeTool(name: string, input: unknown): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    // 验证输入
    const validatedInput = tool.inputSchema.parse(input);
    return tool.handler(validatedInput);
  }

  /**
   * 运行 Agent (非流式)
   */
  async run(prompt: string, signal?: AbortSignal): Promise<AgentResult<string>> {
    return this.runOpenAICompatible(prompt, signal);
  }

  /** 使用 OpenAI-compatible API 运行 Agent。 */
  private async runOpenAICompatible(prompt: string, signal?: AbortSignal): Promise<AgentResult<string>> {
    const toolCallsList: AgentResult["toolCalls"] = [];
    const messages: Array<{ role: string; content: string; tool_calls?: any[] }> = [
      { role: "user", content: prompt },
    ];

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let toolRounds = 0;

    console.log(`[DevScopeAgent.runOpenAICompatible] Starting agent loop`);

    // Agent 循环
    while (true) {
      signal?.throwIfAborted();
      if (toolRounds >= this.maxToolRounds) {
        throw new Error(`Agent exceeded ${this.maxToolRounds} tool rounds`);
      }
      // 添加 system 消息
      const messagesWithSystem = [
        { role: "system", content: this.systemPrompt },
        ...messages,
      ];

      console.log(`[DevScopeAgent.runOpenAICompatible] Sending model request...`);
      console.log(`[DevScopeAgent.runOpenAICompatible] Messages count: ${messagesWithSystem.length}`);
      console.log(`[DevScopeAgent.runOpenAICompatible] Tools count: ${this.getToolDefinitions().length}`);

      const requestBody = buildChatRequestBody(
        {
          model: this.model,
          messages: messagesWithSystem as any,
          maxTokens: this.maxTokens,
          tools: this.getToolDefinitions() as any,
        },
        resolveProviderCapabilities(this.model),
      );
      const response = await this.openaiClient.chat.completions.create(
        requestBody as any,
        signal ? { signal } : undefined,
      );

      console.log(`[DevScopeAgent.runOpenAICompatible] Received model response`);
      console.log(`[DevScopeAgent.runOpenAICompatible] Usage:`, response.usage);

      totalInputTokens += response.usage?.prompt_tokens || 0;
      totalOutputTokens += response.usage?.completion_tokens || 0;

      const choice = response.choices[0];
      if (!choice) {
        throw new Error("No response from OpenAI-compatible API");
      }

      console.log(`[DevScopeAgent.runOpenAICompatible] Choice message:`, choice.message);

      // 检查是否需要工具调用
      const responseToolCalls = choice.message.tool_calls;

      if (!responseToolCalls || responseToolCalls.length === 0) {
        // 没有工具调用，返回最终结果
        const finalText = choice.message.content || "";
        console.log(`[DevScopeAgent.runOpenAICompatible] No tool calls, returning final text`);

        return {
          output: finalText,
          toolCalls: toolCallsList,
          usage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
          },
        };
      }

      console.log(`[DevScopeAgent.runOpenAICompatible] Tool calls detected: ${responseToolCalls.length}`);
      toolRounds += 1;

      // 执行工具调用
      const toolMessages: any[] = [];

      for (const toolCall of responseToolCalls) {
        signal?.throwIfAborted();
        const functionName = toolCall.function.name;
        const functionArgs = JSON.parse(toolCall.function.arguments);

        console.log(`[DevScopeAgent.runOpenAICompatible] Executing tool: ${functionName}`);

        try {
          const result = await this.executeTool(functionName, functionArgs);
          console.log(`[DevScopeAgent.runOpenAICompatible] Tool ${functionName} succeeded`);
          toolCallsList.push({
            tool: functionName,
            input: functionArgs,
            output: result,
          });
          toolMessages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify(result),
          });
        } catch (error) {
          console.error(`[DevScopeAgent.runOpenAICompatible] Tool ${functionName} failed:`, error);
          toolMessages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
          });
        }
      }

      // 添加助手消息和工具结果到对话历史
      messages.push({
        role: "assistant",
        content: choice.message.content || "",
        tool_calls: responseToolCalls,
      });
      messages.push(...toolMessages);
    }
  }

  /**
   * 运行 Agent (流式)
   */
  async stream(
    prompt: string,
    callbacks: StreamCallbacks = {},
    signal?: AbortSignal,
  ): Promise<AgentResult<string>> {
    return this.streamOpenAICompatible(prompt, callbacks, signal);
  }

  /**
   * 使用 OpenAI 兼容 API 流式运行 Agent (简化版，使用非流式 + 回调)
   */
  private async streamOpenAICompatible(
    prompt: string,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AgentResult<string>> {
    console.log(`[DevScopeAgent.streamOpenAICompatible] Starting stream execution`);
    try {
      // 简化版：使用非流式实现，但仍然触发回调
      const result = await this.runOpenAICompatible(prompt, signal);

      console.log(`[DevScopeAgent.streamOpenAICompatible] Execution completed, triggering callbacks`);

      // 触发文本回调
      if (result.output) {
        callbacks.onText?.(result.output);
      }

      // 触发工具回调
      for (const toolCall of result.toolCalls) {
        callbacks.onToolUse?.(toolCall.tool, toolCall.input);
        callbacks.onToolResult?.(toolCall.tool, toolCall.output);
      }

      return result;
    } catch (error) {
      console.error(`[DevScopeAgent.streamOpenAICompatible] Error during execution:`, error);
      throw error;
    }
  }
}

// ============================================================================
// 工厂函数
// ============================================================================

/**
 * 创建 DevScopeAgent 实例
 */
export function createAgent(config?: DevScopeAgentConfig): DevScopeAgent {
  return new DevScopeAgent(config);
}
