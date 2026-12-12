const express = require('express');
const cors = require('cors');
const graphsRouter = require('./routes/graphs');
const alertsRouter = require('./routes/alerts.routes');
const healthRoutes = require('./routes/health.routes');
const telemetryRoutes = require('./routes/telemetry.routes');
const config = require('./config/env');

const app = express();
const port = config.port;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api/graphs', graphsRouter);
app.use('/api/alerts', alertsRouter);
app.use('/api/telemetry', telemetryRoutes);
app.use('/health', healthRoutes);

app.get('/', (req, res) => {
  res.json({ message: 'NexusFlow server is running.' });
});

if (require.main === module) {
  app.listen(port, () => {
    console.log(`NexusFlow server listening on http://localhost:${port}`);
  });
}

module.exports = app;