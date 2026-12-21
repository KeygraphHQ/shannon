import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { generateTOTP } from '../../../tools-core/totp.js';

export function buildTotpTool(): ToolDefinition {
  return defineTool({
    name: 'generate_totp',
    label: 'Generate TOTP',
    description:
      'Generates a 6-digit TOTP code from a Base32 secret. Use this when a web application prompts for a 2FA/MFA verification code during authentication. The code is valid for approximately 30 seconds.',
    promptSnippet: 'generate_totp - Generate a 6-digit TOTP code for 2FA authentication.',
    parameters: Type.Object({
      secret: Type.String({ description: 'Base32 encoded TOTP secret (e.g., JBSWY3DPEHPK3PXP)' }),
    }),
    async execute(_id, params) {
      try {
        const result = generateTOTP(params.secret as string);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                totpCode: result.totpCode,
                timestamp: result.timestamp,
                expiresIn: result.expiresIn,
                status: 'success',
              }),
            },
          ],
          details: undefined,
        };
      } catch (err) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ status: 'error', error: (err as Error).message }),
            },
          ],
          isError: true,
          details: undefined,
        };
      }
    },
  });
}
