const jwt = require('jsonwebtoken');
const prisma = require('../lib/prisma');

// Short-lived in-memory user cache to avoid a DB round-trip on every request
const USER_CACHE_TTL_MS = 60 * 1000;
const userCache = new Map();

/**
 * Middleware: Verifica JWT e popula req.user
 */
async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token de autenticação não fornecido' });
    }

    const token = authHeader.split(' ')[1];
    let decoded;
    try {
      const secret = process.env.JWT_SECRET || 'hotel_central_dev_fallback_secret';
      decoded = jwt.verify(token, secret);
    } catch (err) {
      return res.status(401).json({ error: 'Token inválido ou expirado' });
    }

    const now = Date.now();
    const cached = userCache.get(decoded.id);
    let user;
    if (cached && cached.expiresAt > now) {
      user = cached.user;
    } else {
      user = await prisma.user.findUnique({
        where: { id: decoded.id },
        select: { id: true, nome: true, email: true, perfil: true, ativo: true },
      });
      if (user) {
        userCache.set(decoded.id, { user, expiresAt: now + USER_CACHE_TTL_MS });
      }
    }

    if (!user || !user.ativo) {
      return res.status(401).json({ error: 'Usuário não encontrado ou inativo' });
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Middleware: Verifica se o perfil do usuário está entre os permitidos
 */
function authorize(...perfis) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Não autenticado' });
    }
    if (!perfis.includes(req.user.perfil)) {
      return res.status(403).json({ error: 'Acesso negado. Permissão insuficiente.' });
    }
    next();
  };
}

/**
 * Middleware: Verifica se o usuário é ADMIN
 */
const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.perfil !== 'ADMIN') {
    return res.status(403).json({ error: 'Acesso restrito a administradores' });
  }
  next();
};

module.exports = { authenticate, authorize, requireAdmin };
