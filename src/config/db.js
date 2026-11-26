const mysql = require("mysql2/promise");
require("dotenv").config();

function buildPoolConfig(env = process.env) {
  const config = {
    host: env.DB_HOST,
    port: parseInt(env.DB_PORT || "3306", 10),
    user: env.DB_USER,
    password: env.DB_PASS,
    database: env.DB_NAME,
    timezone: "+07:00",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  };

  if (env.DB_SSL === "true") {
    config.ssl = { minVersion: "TLSv1.2", rejectUnauthorized: true };
  }

  return config;
}

const pool = mysql.createPool(buildPoolConfig());

// Test the connection
pool
  .getConnection()
  .then((connection) => {
    console.log("[INFO][MySQL] Connected to database successfully.");
    connection.release();
  })
  .catch((err) => {
    console.error("[ERROR][MySQL] Error connecting to MySQL database:", err);
  });

pool.buildPoolConfig = buildPoolConfig;

module.exports = pool;
