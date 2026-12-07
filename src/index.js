const app = require('./service.js');
const { startMetricsReporter } = require('./metrics.js');

const port = process.argv[2] || 3000;
app.listen(port, () => {
  startMetricsReporter();
  console.log(`Server started on port ${port}`);
});
