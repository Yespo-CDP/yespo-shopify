release: npx prisma migrate deploy
web: npm run build && npm run setup && (npm run migrate:tokens || true) && (npm run seed:shop-keys || true) && npm run start
worker: npm run worker