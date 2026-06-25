import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { loadSkillContent, discoverSkills } from '../agent/skills.js';
import type { ToolDefinition, ToolContext } from './tools.js';

/**
 * Skill tool — loads a skill's full SKILL.md content on demand.
 * Mirrors Claude Code's SkillTool.
 *
 * In the system prompt, only name + short description are listed (for discovery).
 * When the model calls this tool, the full markdown is loaded and injected.
 */
export function createSkillTool(skillsDir: string): ToolDefinition {
  return {
    name: 'Skill',
    description: `Execute a skill within the main conversation.

When users ask you to perform tasks, check if any of the available skills match. Skills provide specialized capabilities and domain knowledge.

How to invoke:
- Use this tool with the skill name
- Example: skill="daily-assistant" — invoke the daily-assistant skill

Important:
- Available skills are listed in system-reminder messages in the conversation.
- When a skill matches the user's request, this is a BLOCKING REQUIREMENT: invoke Skill BEFORE generating any other response about the task.
- NEVER mention a skill without actually calling this tool.
- Do not invoke a skill that is already running.
- If you see a <command-name> tag in the current conversation turn, the skill has ALREADY been loaded.
- This tool name must be called exactly as \`Skill\`.`,
    category: 'readonly',
    timeoutMs: 5000,
    parameters: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'The skill name to invoke (folder name under workspace/skills/)' },
      },
      required: ['skill'],
    },
    executor: async (params, ctx) => {
      const skillName = params.skill as string;
      if (!skillName || skillName.includes('/') || skillName.includes('..')) {
        return { content: `错误: 无效的 skill 名 "${skillName}"` };
      }

      const content = loadSkillContent(skillsDir, skillName);
      if (!content) {
        const available = discoverSkills(skillsDir).map(s => s.name).join(', ');
        return { content: `错误: Skill "${skillName}" 未找到。可用 skills: ${available || '(无)'}` };
      }

      return { content: `<command-name>/${skillName}</command-name>\n\n${content}` };
    },
  };
}
