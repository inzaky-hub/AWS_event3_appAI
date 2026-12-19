import { createHarness } from '@strands-agents/harness'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

if (!process.env.GROQ_API_KEY) {
  throw new Error('GROQ_API_KEY is not set')
}

const model = new OpenAIModel({
  api: 'chat',
  modelId: 'openai/gpt-oss-120b',
  apiKey: process.env.GROQ_API_KEY,
  clientConfig: {
    baseURL: 'https://api.groq.com/openai/v1',
  },
})

const agent = await createHarness({
  model,
  builtinTools: [],
})

const prompt =
  process.argv.slice(2).join(' ') ||
  'Présente-toi en français et explique brièvement ce que tu peux faire.'

const result = await agent.invoke(prompt)
console.log(result)
