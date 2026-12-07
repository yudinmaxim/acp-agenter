docker stop acp-agenter
docker rm acp-agenter
docker build -t acp-agenter .
docker run -d --name acp-agenter -p 20128:20128 --env-file .env -v acp-agenter-data:/app/data acp-agenter