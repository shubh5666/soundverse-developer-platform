FROM node:22-alpine

WORKDIR /app
COPY backend/package*.json ./
RUN npm ci
COPY backend/tsconfig.json ./
COPY backend/src ./src
COPY openapi.yaml ./openapi.yaml

EXPOSE 3000
CMD ["npm", "run", "dev"]
