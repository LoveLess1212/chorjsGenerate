import 'dotenv/config';
import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import {
  OpenAISemanticChoreographySchema,
  SemanticChoreographySpec
} from './semantic-choreo-schema';
import { SEMANTIC_EXTRACTION_PROMPT } from './semantic-prompt';
import { LoggingService } from '../logging-service';

export interface GenerateSemanticChoreoOptions {
  model?: string;
}

const DEFAULT_MODEL = 'gpt-4.1-mini';

export class OpenAISemanticChoreoClient {
  private readonly client: OpenAI;

  constructor(
    private readonly logger = new LoggingService(),
    apiKey = process.env.OPENAI_API_KEY
  ) {
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is required in a .env file or environment variable to call OpenAI.');
    }
    this.client = new OpenAI({ apiKey });
  }

  async extractSemantics(
    penaltyRuleText: string,
    options: GenerateSemanticChoreoOptions = {}
  ): Promise<SemanticChoreographySpec> {
    const model = options.model ?? process.env.OPENAI_MODEL ?? DEFAULT_MODEL;
    const completion = await this.client.chat.completions.parse({
      model,
      response_format: zodResponseFormat(OpenAISemanticChoreographySchema, 'semantic_choreography'),
      messages: [
        { role: 'system', content: SEMANTIC_EXTRACTION_PROMPT },
        { role: 'user', content: penaltyRuleText }
      ]
    });

    const parsed = completion.choices[0]?.message?.parsed;
    if (!parsed) {
      throw new Error('OpenAI returned a response that could not be parsed as SemanticChoreographySpec.');
    }

    await this.logger.log('openai.semantic_choreo.extracted', {
      provider: 'openai',
      model,
      inputCharacters: penaltyRuleText.length,
      laneCount: parsed.lanes.length,
      parsed
    });

    return parsed;
  }
}
