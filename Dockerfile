FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY tests ./tests
EXPOSE 3000
CMD ["node", "src/server.js"]
