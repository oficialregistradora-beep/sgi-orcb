-- Correção do caixa pelas atendentes (pedido da Oficial, 14/12/2026): estorno e novo lançamento no próprio dia
-- até as 08:40 do dia útil seguinte (e enquanto o dia não for fechado). Depois, só quem tem "caixa.fechar"
-- (Bárbara) corrige. O horário-limite, em minutos desde a meia-noite (08:40 = 520), fica em Configurações → Parâmetros.
INSERT INTO settings (key, value, description) VALUES
  ('caixa.correcao_ate_minutos', '520', 'Caixa: horário-limite do dia útil seguinte para a atendente corrigir os lançamentos do dia (minutos desde 00:00; 520 = 08:40). Depois, só quem fecha o caixa corrige');
