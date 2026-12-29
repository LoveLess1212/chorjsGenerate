import * as fs from 'node:fs/promises';
import { SemanticChoreographySpec, SemanticToBpmnService } from '../src';

async function run(): Promise<void> {
  const [inputJsonPath, outputBpmnPath] = process.argv.slice(2);
  if (!inputJsonPath) {
    console.error('Usage: npm run compile:json -- <input.json> [output.bpmn]');
    process.exit(1);
  }

  const raw = await fs.readFile(inputJsonPath, 'utf8');
  const spec = JSON.parse(raw) as SemanticChoreographySpec;
  const service = new SemanticToBpmnService();
  const { filePath } = await service.generateXML(spec, outputBpmnPath);
  console.log(`Compiled ${inputJsonPath} -> ${filePath}`);
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
