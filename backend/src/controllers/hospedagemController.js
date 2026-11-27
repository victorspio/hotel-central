const prisma = require('../lib/prisma');
const { getDiariaTarifa } = require('./tarifasController');

/**
 * Parses a date-only string (YYYY-MM-DD) at 12:00 UTC so it maps to the same
 * calendar date in both UTC and Brazil (UTC-3), avoiding off-by-one day shifts.
 */
function parseStayDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return new Date(`${value.trim()}T12:00:00.000Z`);
  }
  return new Date(value);
}

/**
 * Extracts YYYY-MM-DD in America/Sao_Paulo, preserving legacy date-only values
 * stored at exact midnight UTC (00:00:00.000Z).
 */
function toCalendarDateString(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  ) {
    return d.toISOString().slice(0, 10);
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}

/**
 * Calculates hotel daily stays (diárias) by calendar days between check-in and check-out.
 * Entering today and leaving tomorrow counts as 1 diária (minimum 1).
 */
function calcDiarias(dataEntrada, dataSaida) {
  const startStr = toCalendarDateString(dataEntrada);
  const endStr = toCalendarDateString(dataSaida);
  const startMs = Date.parse(`${startStr}T00:00:00.000Z`);
  const endMs = Date.parse(`${endStr}T00:00:00.000Z`);
  const diffDays = Math.round((endMs - startMs) / 86400000);
  return Math.max(1, diffDays);
}

/**
 * Determines the tariff type based on quarto properties.
 */
function getTipoTarifa(quarto) {
  if (quarto.tipo === 'ESQUEMA') return 'ESQUEMA';
  if (quarto.tipo === 'SUITE_PREMIUM') return 'SUITE_PREMIUM';
  if (quarto.tipo === 'COMPLETO') return 'COMPLETO';
  if (quarto.tipo === 'SIMPLES' && quarto.temArCondicionado) return 'SIMPLES_COM_AR';
  return 'SIMPLES_SEM_AR';
}

const listar = async (req, res, next) => {
  try {
    const { status, clienteId, quartoId, dataInicio, dataFim, page = 1, limit = 20 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const where = {};
    if (status) where.status = status;
    if (clienteId) where.clienteId = Number(clienteId);
    if (quartoId) where.quartoId = Number(quartoId);
    if (dataInicio || dataFim) {
      where.dataEntrada = {};
      if (dataInicio) where.dataEntrada.gte = new Date(dataInicio);
      if (dataFim) where.dataEntrada.lte = new Date(dataFim);
    }

    const [hospedagens, total] = await Promise.all([
      prisma.hospedagem.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
        include: {
          cliente: { select: { id: true, nome: true, cpf: true, telefone: true } },
          quarto: { select: { id: true, numero: true, predio: true, tipo: true, temArCondicionado: true, valorDiaria: true } },
          _count: { select: { consumosExtras: true } },
        },
      }),
      prisma.hospedagem.count({ where }),
    ]);

    const totalPages = Math.ceil(total / Number(limit)) || 1;

    res.json({
      data: hospedagens,
      hospedagens,
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages,
      pagination: { page: Number(page), limit: Number(limit), total, totalPages },
    });
  } catch (err) {
    next(err);
  }
};

const buscar = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [hospedagem, todasTarifas] = await Promise.all([
      prisma.hospedagem.findUnique({
        where: { id: Number(id) },
        include: {
          cliente: true,
          quarto: true,
          consumosExtras: { orderBy: { data: 'desc' } },
          lancamento: true,
        },
      }),
      prisma.tarifaQuarto.findMany(),
    ]);

    if (!hospedagem) {
      return res.status(404).json({ error: 'Hospedagem não encontrada' });
    }

    // Calculate current total if still active
    let totalConsumos = hospedagem.consumosExtras.reduce((sum, c) => sum + c.valor, 0);
    if (hospedagem.status === 'ATIVA') {
      const agora = new Date();
      if (hospedagem.tipo === 'ESQUEMA') {
        const diariaTotal = hospedagem.valorDiariaPessoa || 30;
        hospedagem._totalProvisorio = 1 * diariaTotal + totalConsumos;
        hospedagem._valorDiaria = diariaTotal;
        hospedagem._valorPorPessoa = diariaTotal;
        hospedagem._diasProvisorio = 1;
      } else {
        const hojeStr = toCalendarDateString(agora);
        const prevStr = toCalendarDateString(hospedagem.previsaoSaida);
        const dataRef = hojeStr > prevStr ? agora : hospedagem.previsaoSaida;
        const dias = calcDiarias(hospedagem.dataEntrada, dataRef);
        // Busca tarifa para cálculo provisório considerando o tipo da hospedagem e o prédio (Hotel ou Anexo)
        const tipoTarifa = hospedagem.tipoTarifa || getTipoTarifa(hospedagem.quarto);
        const predio = hospedagem.quarto?.predio || 'CENTRAL';
        const tarifa = todasTarifas.find(t => t.tipo === tipoTarifa && t.predio === predio) || null;
        const diariaTotal = getDiariaTarifa(tarifa, hospedagem.numHospedes, hospedagem.valorDiariaPessoa || (hospedagem.quarto?.valorDiaria ? hospedagem.quarto.valorDiaria / hospedagem.numHospedes : 0));
        const valorPorPessoa = diariaTotal / (hospedagem.numHospedes || 1);
        hospedagem._totalProvisorio = dias * diariaTotal + totalConsumos;
        hospedagem._valorDiaria = diariaTotal;
        hospedagem._valorPorPessoa = valorPorPessoa;
        hospedagem._diasProvisorio = dias;
      }
    }

    res.json({ ...hospedagem, totalConsumos });
  } catch (err) {
    next(err);
  }
};

const criar = async (req, res, next) => {
  try {
    const {
      clienteId,
      quartoId,
      dataEntrada,
      previsaoSaida,
      numHospedes,
      tipo,
      temArCondicionado,
      observacoes
    } = req.body;

    if (!clienteId || !quartoId || !dataEntrada || !previsaoSaida) {
      return res.status(400).json({ error: 'clienteId, quartoId, dataEntrada e previsaoSaida são obrigatórios' });
    }

    const dataEntradaParsed = parseStayDate(dataEntrada);
    const previsaoSaidaParsed = parseStayDate(previsaoSaida);

    const tipoUpper = String(tipo || '').toUpperCase();
    const tipoHospedagem = ['SIMPLES', 'COMPLETO', 'SUITE_PREMIUM', 'ESQUEMA'].includes(tipoUpper) ? tipoUpper : 'SIMPLES';
    const arCondicionado = tipoHospedagem === 'SIMPLES' ? Boolean(temArCondicionado) : false;

    let tipoTarifa = req.body.tipoTarifa;
    if (!tipoTarifa) {
      if (tipoHospedagem === 'ESQUEMA') tipoTarifa = 'ESQUEMA';
      else if (tipoHospedagem === 'SUITE_PREMIUM') tipoTarifa = 'SUITE_PREMIUM';
      else if (tipoHospedagem === 'COMPLETO') tipoTarifa = 'COMPLETO';
      else tipoTarifa = arCondicionado ? 'SIMPLES_COM_AR' : 'SIMPLES_SEM_AR';
    }

    // Validate quarto, cliente, date conflicts, and fetch tarifas in a single parallel round-trip
    const [quarto, cliente, conflito, tarifas] = await Promise.all([
      prisma.quarto.findUnique({ where: { id: Number(quartoId) } }),
      prisma.cliente.findUnique({ where: { id: Number(clienteId) } }),
      prisma.hospedagem.findFirst({
        where: {
          quartoId: Number(quartoId),
          status: 'ATIVA',
          dataEntrada: { lte: previsaoSaidaParsed },
          previsaoSaida: { gte: dataEntradaParsed },
        },
      }),
      prisma.tarifaQuarto.findMany({ where: { tipo: tipoTarifa } }),
    ]);

    if (!quarto) return res.status(404).json({ error: 'Quarto não encontrado' });
    if (quarto.status !== 'LIVRE') {
      return res.status(409).json({ error: `Quarto não está livre. Status atual: ${quarto.status}` });
    }
    if (!cliente || !cliente.ativo) return res.status(404).json({ error: 'Cliente não encontrado ou inativo' });
    if (conflito) {
      return res.status(409).json({ error: 'Quarto já possui reserva no período informado' });
    }

    const predio = quarto.predio || 'CENTRAL';
    const tarifa = tarifas.find(t => t.predio === predio) || null;

    let diariaTotal;
    let valorDiariaPessoa;

    if (tipoHospedagem === 'ESQUEMA') {
      const valorInformado = req.body.valorDiaria != null
        ? Number(req.body.valorDiaria)
        : (req.body.valorEsquema != null ? Number(req.body.valorEsquema) : null);

      if (valorInformado != null && !isNaN(valorInformado) && valorInformado > 0) {
        diariaTotal = valorInformado;
      } else {
        diariaTotal = getDiariaTarifa(tarifa, numHospedes, 30);
      }
      valorDiariaPessoa = diariaTotal; // Valor fixo do descanso
    } else {
      diariaTotal = getDiariaTarifa(tarifa, numHospedes, quarto.valorDiaria ? quarto.valorDiaria / (Number(numHospedes) || 1) : 0);
      valorDiariaPessoa = diariaTotal / (Number(numHospedes) || 1);
    }

    // Batch transaction executes both writes in a single DB round-trip
    const [h] = await prisma.$transaction([
      prisma.hospedagem.create({
        data: {
          clienteId: Number(clienteId),
          quartoId: Number(quartoId),
          dataEntrada: dataEntradaParsed,
          previsaoSaida: previsaoSaidaParsed,
          numHospedes: Number(numHospedes) || 1,
          tipo: tipoHospedagem,
          temArCondicionado: arCondicionado,
          tipoTarifa,
          valorDiariaPessoa,
          observacoes,
          status: 'ATIVA',
        },
      }),
      prisma.quarto.update({
        where: { id: Number(quartoId) },
        data: { status: 'OCUPADO' },
      }),
    ]);

    const dias = tipoHospedagem === 'ESQUEMA' ? 1 : calcDiarias(dataEntradaParsed, previsaoSaidaParsed);
    const hospedagem = {
      ...h,
      cliente: { id: cliente.id, nome: cliente.nome, cpf: cliente.cpf, telefone: cliente.telefone },
      quarto: { ...quarto, status: 'OCUPADO' },
      consumosExtras: [],
      totalConsumos: 0,
      _diasProvisorio: dias,
      _valorDiaria: diariaTotal,
      _valorPorPessoa: valorDiariaPessoa,
      _totalProvisorio: dias * diariaTotal,
    };

    res.status(201).json(hospedagem);
  } catch (err) {
    next(err);
  }
};

const atualizar = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { previsaoSaida, numHospedes, observacoes } = req.body;

    const hospedagem = await prisma.hospedagem.findUnique({ where: { id: Number(id) } });
    if (!hospedagem) return res.status(404).json({ error: 'Hospedagem não encontrada' });
    if (hospedagem.status !== 'ATIVA') {
      return res.status(409).json({ error: 'Apenas hospedagens ativas podem ser editadas' });
    }

    const updated = await prisma.hospedagem.update({
      where: { id: Number(id) },
      data: {
        previsaoSaida: previsaoSaida ? parseStayDate(previsaoSaida) : undefined,
        numHospedes: numHospedes !== undefined ? Number(numHospedes) : undefined,
        observacoes,
      },
      include: {
        cliente: { select: { id: true, nome: true } },
        quarto: { select: { id: true, numero: true, tipo: true, temArCondicionado: true, valorDiaria: true } },
      },
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
};

const checkout = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { formaPagamento, observacoes } = req.body;

    const hospedagem = await prisma.hospedagem.findUnique({
      where: { id: Number(id) },
      include: {
        quarto: true,
        consumosExtras: true,
        lancamento: true,
      },
    });

    if (!hospedagem) return res.status(404).json({ error: 'Hospedagem não encontrada' });
    if (hospedagem.status !== 'ATIVA') {
      return res.status(409).json({ error: 'Hospedagem não está ativa' });
    }

    const dataSaida = new Date();
    let dias = 1;
    let totalDiarias;
    if (hospedagem.tipo === 'ESQUEMA') {
      const diariaTotal = hospedagem.valorDiariaPessoa || 30;
      totalDiarias = diariaTotal;
      dias = 1;
    } else {
      dias = calcDiarias(hospedagem.dataEntrada, dataSaida);
      const tipoTarifa = hospedagem.tipoTarifa || getTipoTarifa(hospedagem.quarto);
      const predio = hospedagem.quarto?.predio || 'CENTRAL';
      const tarifa = await prisma.tarifaQuarto.findFirst({ where: { tipo: tipoTarifa, predio } });
      const diariaTotal = getDiariaTarifa(tarifa, hospedagem.numHospedes, hospedagem.valorDiariaPessoa || (hospedagem.quarto?.valorDiaria ? hospedagem.quarto.valorDiaria / hospedagem.numHospedes : 0));
      totalDiarias = dias * diariaTotal;
    }
    const totalConsumos = hospedagem.consumosExtras.reduce((sum, c) => sum + c.valor, 0);
    const valorTotal = totalDiarias + totalConsumos;

    const result = await prisma.$transaction(async (tx) => {
      const h = await tx.hospedagem.update({
        where: { id: Number(id) },
        data: {
          status: 'FINALIZADA',
          dataSaida,
          valorTotal,
          formaPagamento: formaPagamento || null,
          observacoes: observacoes || hospedagem.observacoes,
        },
        include: {
          cliente: { select: { id: true, nome: true } },
          quarto: { select: { id: true, numero: true, tipo: true } },
          consumosExtras: true,
        },
      });

      await tx.quarto.update({
        where: { id: hospedagem.quartoId },
        data: { status: 'LIMPEZA' },
      });

      let lancamento;
      if (!hospedagem.lancamento) {
        lancamento = await tx.lancamentoFinanceiro.create({
          data: {
            tipo: 'RECEITA',
            categoria: 'Hospedagem',
            descricao: `Checkout - ${h.cliente.nome} - Quarto ${h.quarto.numero}`,
            valor: valorTotal,
            data: dataSaida,
            formaPagamento: formaPagamento || null,
            status: 'PAGO',
            hospedagemId: Number(id),
          },
        });
      } else {
        lancamento = await tx.lancamentoFinanceiro.update({
          where: { id: hospedagem.lancamento.id },
          data: {
            valor: valorTotal,
            status: 'PAGO',
            formaPagamento: formaPagamento || null,
            data: dataSaida,
          },
        });
      }

      return { ...h, lancamento, dias, totalDiarias, totalConsumos, valorTotal };
    });

    res.json(result);
  } catch (err) {
    next(err);
  }
};

const adicionarConsumo = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { descricao, categoria, valor, data } = req.body;

    if (!descricao || !valor) {
      return res.status(400).json({ error: 'Descrição e valor são obrigatórios' });
    }

    const hospedagem = await prisma.hospedagem.findUnique({ where: { id: Number(id) } });
    if (!hospedagem) return res.status(404).json({ error: 'Hospedagem não encontrada' });
    if (hospedagem.status !== 'ATIVA') {
      return res.status(409).json({ error: 'Só é possível adicionar consumos em hospedagens ativas' });
    }

    const consumo = await prisma.consumoExtra.create({
      data: {
        hospedagemId: Number(id),
        descricao,
        categoria: categoria || 'OUTRO',
        valor: Number(valor),
        data: data ? new Date(data) : new Date(),
      },
    });

    res.status(201).json(consumo);
  } catch (err) {
    next(err);
  }
};

const removerConsumo = async (req, res, next) => {
  try {
    const { id, consumoId } = req.params;

    const consumo = await prisma.consumoExtra.findFirst({
      where: { id: Number(consumoId), hospedagemId: Number(id) },
    });

    if (!consumo) return res.status(404).json({ error: 'Consumo não encontrado' });

    await prisma.consumoExtra.delete({ where: { id: Number(consumoId) } });

    res.json({ message: 'Consumo removido com sucesso' });
  } catch (err) {
    next(err);
  }
};

const alterarStatusQuarto = async (req, res, next) => {
  try {
    const { quartoId } = req.params;
    const { status } = req.body;

    const STATUS_VALIDOS = ['LIVRE', 'OCUPADO', 'LIMPEZA', 'MANUTENCAO'];
    if (!STATUS_VALIDOS.includes(status)) {
      return res.status(400).json({ error: `Status inválido. Use: ${STATUS_VALIDOS.join(', ')}` });
    }

    const quarto = await prisma.quarto.findUnique({
      where: { id: Number(quartoId) },
      include: {
        hospedagens: {
          where: { status: 'ATIVA' },
          include: {
            cliente: { select: { id: true, nome: true } },
          },
          take: 1,
        },
      },
    });
    if (!quarto) return res.status(404).json({ error: 'Quarto não encontrado' });

    const hospedagemAtiva = quarto.hospedagens && quarto.hospedagens.length > 0 ? quarto.hospedagens[0] : null;

    // Bloqueia alteração de status apenas se houver hospedagem ativa com cliente cadastrado
    if (hospedagemAtiva && status !== 'OCUPADO') {
      return res.status(400).json({
        error: `Não é possível alterar o status. O quarto possui hospedagem ativa para ${hospedagemAtiva.cliente?.nome || 'um cliente'}. Realize o check-out primeiro.`,
        hospedagemAtivaId: hospedagemAtiva.id,
      });
    }

    const updated = await prisma.quarto.update({
      where: { id: Number(quartoId) },
      data: { status },
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listar, buscar, criar, atualizar, checkout,
  adicionarConsumo, removerConsumo, alterarStatusQuarto,
};
