import { createHarness } from '@strands-agents/harness'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { tool } from '@strands-agents/sdk'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'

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

// Outil métier: prépare une recherche LinkedIn publique sans demander de connexion.
const linkedinJobSearch = tool({
  name: 'linkedin_job_search',
  description: 'Cree une URL de recherche LinkedIn Jobs a partir d un metier, d une ville et du teletravail.',
  inputSchema: z.object({
    role: z.string().describe('Metier ou mots-cles de l offre'),
    location: z.string().optional().describe('Ville ou pays'),
    remote: z.boolean().optional().describe('Limiter aux offres en teletravail'),
  }),
  callback: ({ role, location, remote }) => {
    const keywords = [role, location, remote ? 'remote' : undefined]
      .filter((value): value is string => Boolean(value))
      .join(' ')
    const params = new URLSearchParams({
      keywords,
      f_TPR: 'r604800',
    })

    if (location) {
      params.set('location', location)
    }

    return {
      url: `https://www.linkedin.com/jobs/search/?${params.toString()}`,
      keywords,
      note: 'Recherche publique: aucune donnee personnelle ou mot de passe LinkedIn n est utilise.',
    }
  },
})

const agent = await createHarness({
  model,
  builtinTools: [],
  printer: false,
  instructions:
    "Tu es Atlas, l'assistant personnel de l'utilisateur. Parle principalement en francais, sois clair, utile et direct. Tu aides sur le developpement, AWS, les agents IA, la preparation d'evenements techniques et les offres d'emploi. Si une question sort de tes informations fiables, demande les details necessaires ou propose une verification.",
  tools: [linkedinJobSearch],
})

// Affiche uniquement les blocs texte de la reponse, pas les metadonnees AgentResult.
function printResponse(result: Awaited<ReturnType<typeof agent.invoke>>): void {
  // Certains modeles retournent plusieurs blocs: le premier bloc contient la reponse principale.
  const firstTextBlock = result.lastMessage.content.find(
    (block) => 'text' in block && typeof block.text === 'string',
  )

  console.log(firstTextBlock && 'text' in firstTextBlock ? firstTextBlock.text : '')
}

const initialPrompt = process.argv.slice(2).join(' ')

// Avec un argument, Atlas repond une fois puis quitte. Sans argument, il demarre le chat terminal.
if (initialPrompt) {
  const result = await agent.invoke(initialPrompt)
  printResponse(result)
} else {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  console.log("Atlas est pret. Ecrivez votre message ou 'exit' pour quitter.")

  while (true) {
    const message = await terminal.question('\nVous: ')

    if (['exit', 'quit', 'q'].includes(message.trim().toLowerCase())) {
      break
    }

    if (!message.trim()) {
      continue
    }

    const result = await agent.invoke(message)
    process.stdout.write('\nAtlas: ')
    printResponse(result)
  }

  terminal.close()
}
