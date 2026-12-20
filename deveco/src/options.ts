import { z } from 'zod'

/** Both plugin entries can be loaded independently. Only accept documented runtime settings. */
export const optionsSchema = z.object({
  python: z.string().optional(), trajvizSource: z.string().min(1).optional(),
  cacheRoot: z.string().min(1).optional(), dashboardPort: z.number().int().min(1).max(65535).optional(),
}).strict()
