import './config.js'; // Load and validate env vars first — will exit if invalid
import express, { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { registerTransactionTools } from './tools/transactions.js';
import { registerStockTools } from './tools/stocks.js';
import { registerBankAccountTools } from './tools/bankAccounts.js';
import { registerBankRecordTools } from './tools/bankRecords.js';
import { registerProfileTools } from './tools/profile.js';
import { registerCategoryTools } from './tools/categories.js';
import { registerTaskTools } from './tools/tasks.js';
import { registerReminderTools } from './tools/reminders.js';
import { registerNutritionTools } from './tools/nutrition.js';
import { registerHealthProfileTools } from './tools/healthProfile.js';
import { registerBodyScanTools } from './tools/bodyScans.js';
import { registerLabReportTools } from './tools/labReports.js';
import { registerWorkoutTools } from './tools/workouts.js';
import { registerDailyMetricsTools } from './tools/dailyMetrics.js';
import { registerSupplementPlanTools } from './tools/supplementPlan.js';
import { registerHealthOverviewTools, HEALTH_INSTRUCTIONS } from './tools/healthOverview.js';
import { registerEnergyTools } from './tools/energy.js';
import { registerTravelTools } from './tools/travel.js';
import { registerLifeDashboardTools } from './tools/lifeDashboard.js';
import { registerContentTemplateTools } from './tools/contentTemplates.js';
import { registerTrainingTools } from './tools/training.js';
import { registerExerciseLibraryTools } from './tools/exerciseLibrary.js';
import { registerCoachModeTools, seedCoachModes } from './tools/coachModes.js';
import { registerInvestmentPlanTools } from './tools/investmentPlan.js';
import { startInvestmentScheduler } from './pullbackChecker.js';
import { registerHerTools } from './tools/her.js';
import { registerOpenclawFileRoutes } from './openclawFilesRoutes.js';
import { createDbApi } from './dbApi.js';
import { startHolidaySync } from './holidaySync.js';
import { startPriceHistoryJob } from './priceHistory.js';

// Set up Express HTTP server with StreamableHTTP transport
const app = express();
// Web app data API — mounted before the global JSON parser so it can use its own body limit
app.use('/api/db', createDbApi());
app.use(express.json());

// Bearer token auth middleware — protects /mcp; /health remains public
function requireBearerToken(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.get('Authorization') ?? '';
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) {
    res.status(401).json({ error: 'Unauthorized', message: 'Valid Bearer token required' });
    return;
  }
  const provided = authHeader.slice(prefix.length);
  const expected = config.MCP_API_KEY;
  // Use constant-time comparison to prevent timing attacks
  let valid = false;
  try {
    valid =
      provided.length === expected.length &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  } catch {
    valid = false;
  }
  if (!valid) {
    res.status(401).json({ error: 'Unauthorized', message: 'Valid Bearer token required' });
    return;
  }
  next();
}

// Health check endpoint — use this to verify the server is running
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', server: 'mywallet-mcp', version: '1.2.0' });
});

// MCP protocol endpoint — requires Bearer token auth
app.all('/mcp', requireBearerToken, async (req, res) => {
  // Create a fresh McpServer instance per request — stateless StreamableHTTP
  // mode requires a new instance for each connection to avoid the
  // "Already connected to a transport" error.
  const server = new McpServer(
    { name: 'mywallet-mcp', version: '1.2.0' },
    { instructions: HEALTH_INSTRUCTIONS },
  );
  registerTransactionTools(server);
  registerStockTools(server);
  registerBankAccountTools(server);
  registerBankRecordTools(server);
  registerProfileTools(server);
  registerCategoryTools(server);
  registerTaskTools(server);
  registerReminderTools(server);
  registerNutritionTools(server);
  registerHealthProfileTools(server);
  registerBodyScanTools(server);
  registerLabReportTools(server);
  registerWorkoutTools(server);
  registerDailyMetricsTools(server);
  registerSupplementPlanTools(server);
  registerHealthOverviewTools(server);
  registerEnergyTools(server);
  registerTravelTools(server);
  registerLifeDashboardTools(server);
  registerContentTemplateTools(server);
  registerTrainingTools(server);
  registerExerciseLibraryTools(server);
  registerCoachModeTools(server);
  registerInvestmentPlanTools(server);
  registerHerTools(server);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless mode
  });
  res.on('close', () => {
    transport.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Regular REST endpoints for OpenClaw workspace file management
registerOpenclawFileRoutes(app);

app.listen(config.PORT, () => {
  console.log(`✅ mywallet-mcp running on http://localhost:${config.PORT}`);
  console.log(`   MCP endpoint : http://localhost:${config.PORT}/mcp`);
  console.log(`   Health check : http://localhost:${config.PORT}/health`);
  console.log(`   User ID      : ${config.TARGET_USER_ID}`);
  seedCoachModes().catch(err => console.error('Failed to seed coach modes:', err));
  startInvestmentScheduler();
  startHolidaySync();
  startPriceHistoryJob();
});
