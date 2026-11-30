FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY public ./public
COPY shared ./shared
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
CMD ["node", "server.js"]
