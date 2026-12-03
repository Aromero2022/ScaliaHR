FROM scaliahr-web:72cb20f
COPY --chown=nextjs:nodejs cluster.cjs /app/cluster.cjs
ENV WEB_PROCESSES=2
CMD ["node", "/app/cluster.cjs"]
