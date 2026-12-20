import { createHarness } from '@strands-agents/harness'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

export async function getAtlasAgent() {
  if (!process.env.GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is not set')
  }

  const model = new OpenAIModel({
    api: 'chat',
    modelId: process.env.GROQ_MODEL_ID || 'openai/gpt-oss-20b',
    apiKey: process.env.GROQ_API_KEY,
    clientConfig: {
      baseURL: 'https://api.groq.com/openai/v1',
    },
  })

  return createHarness({
    model,
    builtinTools: {
      '*': false,
      shell: {
        description: 'Execute une commande locale avec acces au projet et a Internet.',
      },
      read: true,
      write: true,
      edit: true,
      web_fetch: true,
    },
    session: false,
    memory: false,
    printer: false,
    instructions:
      "Tu es Atlas, l'assistant IA de l'utilisateur. Reponds en francais, sois clair, direct et utile. Utilise shell, read, write, edit et web_fetch pour les actions demandees.",
  })
}
